//! Original Halo 3 multiplayer corpse joint motor activation and relaxation.
//!
//! Compiles unmodified routines from:
//! - `source/motor/biped_dead_motor_program.cpp` (`biped_dead_seconds_to_ticks_round`,
//!   `biped_dead_ragdoll_transition_fraction`, `biped_dead_in_airborne_state`,
//!   `biped_relaxation_pose_update_scale`, `biped_relaxation_calculate_best_relaxation_pose`,
//!   `biped_keyframe_ragdoll_motors_to_nodes`, `biped_relaxation_pose_update`, and
//!   `biped_dead_update`'s airborne/ground tick counters)
//! - `source/physics/havok_component.cpp` (`scale_constraint_motor`)
//! - `source/math/real_math.cpp` (`quaternions_multiply`)
//! - `source/math/matrix_math.cpp` (`matrix3x3_rotation_from_quaternion`)
//! - `third_party/havok/hkconstraintsolver/hkMotorBuildJacobian.cpp` (`phys_compute_motor_data`)

use std::cell::Cell;

pub const LINEAR_VELOCITY_THRESHOLD: f32 = 1.0;
pub const ANGULAR_VELOCITY_THRESHOLD: f32 = 4.712389;
pub const RELAXATION_DECAY_SECONDS: f32 = 1.0;
pub const RAGDOLL_TRANSITION_SECONDS: f32 = 1.25;
pub const PROCESSED_PROPORTIONAL_RECOVERY_VEL: f32 = 1.0;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LimbMotorState {
    pub pose: i8,
    pub ticks: i8,
    pub airborne_ticks: i8,
    pub ground_ticks: i8,
    pub last_motion_time: i32,
    pub ragdoll_start_time: i32,
    pub relaxation_state: u8,
    pub _pad: [u8; 3],
}

impl Default for LimbMotorState {
    fn default() -> Self {
        Self::new_ordinary_death()
    }
}

impl LimbMotorState {
    pub const fn new_ordinary_death() -> Self {
        Self {
            pose: -1,
            ticks: 0,
            airborne_ticks: 0,
            ground_ticks: 127,
            last_motion_time: -1,
            ragdoll_start_time: -1,
            relaxation_state: 1,
            _pad: [0; 3],
        }
    }

    pub const fn new_lifted(start_tick: i32) -> Self {
        Self {
            ragdoll_start_time: start_tick,
            ..Self::new_ordinary_death()
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LimbMotorStepResult {
    pub scale: f32,
    pub pose: i32,
    pub pose_changed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PositionMotorStepResult {
    pub target_vel: f32,
    pub max_force: f32,
    pub tau: f32,
    pub damping: f32,
}

extern "C" {
    fn h3_limb_motor_force(max_force: f32, min_force: f32, scale: f32) -> f32;
    fn h3_limb_motor_ragdoll_transition_fraction(ragdoll_start_time: i32, current_tick: i32)
        -> f32;
    fn h3_limb_motor_best_pose(
        forward: *const f32,
        left: *const f32,
        up: *const f32,
        airborne: bool,
    ) -> i32;
    fn h3_limb_motor_step(
        state: *mut LimbMotorState,
        current_tick: i32,
        linear_vel: *const f32,
        angular_vel: *const f32,
        forward: *const f32,
        left: *const f32,
        up: *const f32,
        airborne_contact: bool,
        active: bool,
        out_scale: *mut f32,
        out_pose: *mut i32,
        out_pose_changed: *mut bool,
    );
    fn h3_limb_motor_keyframe_hinge(default_rot: *const f32, node_rot: *const f32) -> f32;
    fn h3_limb_motor_keyframe_ragdoll(
        default_rot: *const f32,
        node_rot: *const f32,
        tb_fwd: *const f32,
        tb_left: *const f32,
        out_rel_mat3: *mut f32,
    );
    fn h3_limb_motor_position_step(
        delta_target: f32,
        pos_error: f32,
        prev_solver_data: f32,
        proportional_vel: f32,
        const_vel: f32,
        frame_dt: f32,
        max_force: f32,
        tau: f32,
        damping: f32,
        out_target_vel: *mut f32,
        out_max_force: *mut f32,
        out_tau: *mut f32,
        out_damping: *mut f32,
    );
}

pub fn motor_force(max_force: f32, min_force: f32, scale: f32) -> f32 {
    unsafe { h3_limb_motor_force(max_force, min_force, scale) }
}

pub fn ragdoll_transition_fraction(ragdoll_start_time: i32, current_tick: i32) -> f32 {
    unsafe { h3_limb_motor_ragdoll_transition_fraction(ragdoll_start_time, current_tick) }
}

pub fn best_pose(forward: [f32; 3], left: [f32; 3], up: [f32; 3], airborne: bool) -> i32 {
    unsafe { h3_limb_motor_best_pose(forward.as_ptr(), left.as_ptr(), up.as_ptr(), airborne) }
}

pub fn step(
    state: &mut LimbMotorState,
    current_tick: i32,
    linear_vel: [f32; 3],
    angular_vel: [f32; 3],
    forward: [f32; 3],
    left: [f32; 3],
    up: [f32; 3],
    airborne_contact: bool,
    active: bool,
) -> LimbMotorStepResult {
    let mut scale = 0.0f32;
    let mut pose = -1i32;
    let mut pose_changed = false;
    unsafe {
        h3_limb_motor_step(
            state as *mut LimbMotorState,
            current_tick,
            linear_vel.as_ptr(),
            angular_vel.as_ptr(),
            forward.as_ptr(),
            left.as_ptr(),
            up.as_ptr(),
            airborne_contact,
            active,
            &mut scale,
            &mut pose,
            &mut pose_changed,
        );
    }
    LimbMotorStepResult {
        scale,
        pose,
        pose_changed,
    }
}

pub fn keyframe_hinge_angle_h3(default_rot: [f32; 4], node_rot: [f32; 4]) -> f32 {
    unsafe { h3_limb_motor_keyframe_hinge(default_rot.as_ptr(), node_rot.as_ptr()) }
}

pub fn keyframe_hinge_angle_babylon(default_rot: [f32; 4], node_rot: [f32; 4]) -> f32 {
    -keyframe_hinge_angle_h3(default_rot, node_rot)
}

pub fn keyframe_ragdoll_rel_mat3(
    default_rot: [f32; 4],
    node_rot: [f32; 4],
    tb_fwd: [f32; 3],
    tb_left: [f32; 3],
) -> [f32; 9] {
    let mut rel = [0.0f32; 9];
    unsafe {
        h3_limb_motor_keyframe_ragdoll(
            default_rot.as_ptr(),
            node_rot.as_ptr(),
            tb_fwd.as_ptr(),
            tb_left.as_ptr(),
            rel.as_mut_ptr(),
        );
    }
    rel
}

pub fn keyframe_ragdoll_euler_xyz(
    default_rot: [f32; 4],
    node_rot: [f32; 4],
    tb_fwd: [f32; 3],
    tb_left: [f32; 3],
) -> [f32; 3] {
    let r = keyframe_ragdoll_rel_mat3(default_rot, node_rot, tb_fwd, tb_left);
    let ay = r[2].clamp(-1.0, 1.0).asin();
    let ax = (-r[5]).atan2(r[8]);
    let az = (-r[1]).atan2(r[0]);
    [ax, ay, az]
}

pub fn position_motor_step(
    delta_target: f32,
    pos_error: f32,
    prev_solver_data: f32,
    proportional_vel: f32,
    const_vel: f32,
    frame_dt: f32,
    max_force: f32,
    tau: f32,
    damping: f32,
) -> PositionMotorStepResult {
    let mut target_vel = 0.0f32;
    let mut out_max_force = 0.0f32;
    let mut out_tau = 0.0f32;
    let mut out_damping = 0.0f32;
    unsafe {
        h3_limb_motor_position_step(
            delta_target,
            pos_error,
            prev_solver_data,
            proportional_vel,
            const_vel,
            frame_dt,
            max_force,
            tau,
            damping,
            &mut target_vel,
            &mut out_max_force,
            &mut out_tau,
            &mut out_damping,
        );
    }
    PositionMotorStepResult {
        target_vel,
        max_force: out_max_force,
        tau: out_tau,
        damping: out_damping,
    }
}

thread_local! {
    static STEP_OUT: Cell<[f32; 8]> = const { Cell::new([0.0; 8]) };
    static RAGDOLL_OUT: Cell<[f32; 3]> = const { Cell::new([0.0; 3]) };
}

#[no_mangle]
pub extern "C" fn sim_limb_motor_force(max_force: f32, min_force: f32, scale: f32) -> f32 {
    motor_force(max_force, min_force, scale)
}

#[no_mangle]
pub extern "C" fn sim_limb_motor_transition_fraction(
    ragdoll_start_time: i32,
    current_tick: i32,
) -> f32 {
    ragdoll_transition_fraction(ragdoll_start_time, current_tick)
}

#[no_mangle]
pub extern "C" fn sim_limb_motor_best_pose(
    fx: f32,
    fy: f32,
    fz: f32,
    lx: f32,
    ly: f32,
    lz: f32,
    ux: f32,
    uy: f32,
    uz: f32,
    airborne: u32,
) -> i32 {
    best_pose([fx, fy, fz], [lx, ly, lz], [ux, uy, uz], airborne != 0)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_limb_motor_step(
    pose: i32,
    ticks: i32,
    airborne_ticks: i32,
    ground_ticks: i32,
    last_motion_time: i32,
    relaxation_state: u32,
    current_tick: i32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    fx: f32,
    fy: f32,
    fz: f32,
    lx: f32,
    ly: f32,
    lz: f32,
    ux: f32,
    uy: f32,
    uz: f32,
    airborne_contact: u32,
    active: u32,
) -> *const f32 {
    let mut state = LimbMotorState {
        pose: pose.clamp(-128, 127) as i8,
        ticks: ticks.clamp(-128, 127) as i8,
        airborne_ticks: airborne_ticks.clamp(-128, 127) as i8,
        ground_ticks: ground_ticks.clamp(-128, 127) as i8,
        last_motion_time,
        ragdoll_start_time: -1,
        relaxation_state: relaxation_state as u8,
        _pad: [0; 3],
    };
    let res = step(
        &mut state,
        current_tick,
        [vx, vy, vz],
        [wx, wy, wz],
        [fx, fy, fz],
        [lx, ly, lz],
        [ux, uy, uz],
        airborne_contact != 0,
        active != 0,
    );
    let packed = [
        res.scale,
        res.pose as f32,
        if res.pose_changed { 1.0 } else { 0.0 },
        state.ticks as f32,
        state.airborne_ticks as f32,
        state.ground_ticks as f32,
        state.last_motion_time as f32,
        0.0,
    ];
    STEP_OUT.with(|cell| {
        cell.set(packed);
        cell.as_ptr() as *const f32
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_limb_motor_keyframe_hinge(
    dx: f32,
    dy: f32,
    dz: f32,
    dw: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    nw: f32,
) -> f32 {
    keyframe_hinge_angle_babylon([dx, dy, dz, dw], [nx, ny, nz, nw])
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_limb_motor_keyframe_ragdoll(
    dx: f32,
    dy: f32,
    dz: f32,
    dw: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    nw: f32,
    tfx: f32,
    tfy: f32,
    tfz: f32,
    tlx: f32,
    tly: f32,
    tlz: f32,
) -> *const f32 {
    let euler = keyframe_ragdoll_euler_xyz([dx, dy, dz, dw], [nx, ny, nz, nw], [tfx, tfy, tfz], [tlx, tly, tlz]);
    RAGDOLL_OUT.with(|cell| {
        cell.set(euler);
        cell.as_ptr() as *const f32
    })
}

// Chrome exposes one normal per body pair. Collect a complete iteration
// before borrowing it in c_character_physics_mode_dead_datum::move. Only
// transient ABI storage is shared; each BodyChain owns its eight state words.
#[derive(Debug, Clone, Copy)]
#[repr(C)]
struct BodyContact {
    normal: [f32; 3],
    other: i32,
}

extern "C" {
    fn h3_dead_move(state: *mut f32, points: *mut BodyContact, count: i32, active: bool,
                    gravity: f32, vx:f32, vy:f32, vz:f32);
}

thread_local! {
    static CONTACTS: std::cell::RefCell<Vec<BodyContact>> = const { std::cell::RefCell::new(Vec::new()) };
    static CONTACT_STATE: Cell<[f32; 8]> = const { Cell::new([0.; 8]) };
}

#[no_mangle]
pub extern "C" fn sim_dead_contact(x:f32, y:f32, z:f32, other:i32) {
    CONTACTS.with(|points| points.borrow_mut().push(BodyContact{ normal:[x,y,z], other }));
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_dead_move(nx:f32, ny:f32, nz:f32, ground:u32, contact:u32, resting:u32,
    airborne:u32, active:u32, gravity:f32, vx:f32, vy:f32, vz:f32) -> *const f32 {
    let mut state=[nx, ny, nz, ground.min(254) as f32, contact.min(254) as f32,
        resting.min(254) as f32, airborne as f32, 0.];
    CONTACTS.with(|points| {
        let mut p=points.borrow_mut();
        // SAFETY: the import consumes n records, writes 8 state floats and
        // releases its iterator before this scratch vector is recycled.
        unsafe { h3_dead_move(state.as_mut_ptr(), p.as_mut_ptr(), p.len() as i32,
                active!=0, gravity, vx, vy, vz) };
        p.clear();
    });
    CONTACT_STATE.with(|out| {
        out.set(state);
        out.as_ptr().cast::<f32>()
    })
}

#[cfg(test)]
mod contact_tests {
    use super::*;

    fn step(prev:[f32;8], active:bool) -> [f32;8] {
        sim_dead_move(prev[0],prev[1],prev[2],prev[3] as u32,prev[4] as u32,prev[5] as u32,
            prev[6] as u32,active as u32,4.17,0.,0.,0.);
        CONTACT_STATE.with(Cell::get)
    }

    #[test]
    fn wall_and_floor_contact_order_does_not_change_support() {
        let fall = step([0.;8],true);
        assert_eq!(fall[6],1.);
        sim_dead_contact(1.,0.,0.,-1);
        let wall = step(fall,true);
        assert_eq!(wall[3..7],[0.,1.,1.,1.]);
        sim_dead_contact(0.,0.,1.,-1);
        sim_dead_contact(1.,0.,0.,-1);
        let landed = step(wall,true);
        sim_dead_contact(1.,0.,0.,-1);
        sim_dead_contact(0.,0.,1.,-1);
        assert_eq!(step(wall,true),landed);
        assert_eq!(landed,[0.,0.,1.,1.,2.,2.,0.,1.]);
        assert_eq!(step(landed,true)[6],1.,"previous contacts leaked");
        assert_eq!(step(landed,false)[6],0.,"an inactive Havok island has support");
    }

    #[test]
    fn ground_normal_blends_only_on_persistent_contact() {
        let fall=step([0.;8],true);
        sim_dead_contact(0.,0.,1.,-1);
        let landed=step(fall,true);
        sim_dead_contact(0.,1.,0.,1);
        let rolling=step(landed,true);
        assert_eq!(rolling[6],0.);
        assert_eq!(rolling[5],0.);
        assert_eq!(rolling[7],0.);
        assert!((rolling[2]-std::f32::consts::FRAC_1_SQRT_2).abs()<1e-6);
        sim_dead_contact(0.,1.,0.,1);
        assert_eq!(step(rolling,true)[6],1.);
    }
}