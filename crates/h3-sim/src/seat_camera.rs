//! Minimal Rust FFI for Halo 3's game director, first-person/following camera,
//! and observer quintic-polynomial transition + collision pipeline executed on
//! vehicle entry, dismount, ejection, boarding takeover, and seat swaps.
//!
//! Direct `@source` imports in `crates/h3-sim/native/seat_camera.cpp.in`:
//! - `source/objects/object_types.cpp`: `g_unit_entering_state_names`
//! - `source/units/motor_enums.h`: `e_motor_program`
//! - `source/motor/mover_inline.h`: `mover_get_motor_program`,
//!   `mover_has_variable_camera_up`
//! - `source/motor/mover.cpp`: `mover_is_in_entering_state`
//! - `source/game/players.cpp`: `unit_get_camera_info`,
//!   `player_build_aiming_vector_from_facing`
//! - `source/units/units.cpp`: `unit_adjust_first_person_camera`
//! - `source/units/bipeds.cpp`: `biped_get_physics_pill_from_definition`
//! - `source/camera/game_director.cpp`: `weapon_uses_3rd_person_camera`,
//!   `director_game_desired_perspective`, `c_game_director::update`
//! - `source/camera/director.cpp`: `director_update`,
//!   `director_get_effective_perspective`, `c_director::set_camera_mode`,
//!   `director_update_observer_set_camera`, `c_director::update`
//! - `source/camera/first_person_camera.cpp`:
//!   `first_person_camera_zoom_scaled_distance`,
//!   `first_person_camera_for_unit_and_vector`, `c_first_person_camera::update`
//! - `source/camera/following_camera.cpp`: `c_following_camera::set_target`,
//!   `camera_track_splut`, `compute_t_from_pitch`,
//!   `following_camera_update_acceleration`,
//!   `following_camera_vehicle_has_fixed_camera_yaw`,
//!   `following_camera_display_velocity`, `c_following_camera::update`
//! - `source/camera/observer.cpp`: `observer_valid_camera_command`,
//!   `observer_validate_camera_command`, `observer_result_clear`,
//!   `observer_clear`, `observer_update_command`,
//!   `observer_compute_motion_delta`, `observer_update_polynomial`,
//!   `observer_update_accelerations`, `observer_update_velocities`,
//!   `observer_rotation_epsilon`, `observer_rotate_axes`,
//!   `observer_update_interpolation`, `observer_result_compute_parameters`,
//!   `observer_update_result`, `observer_update_camera_position`,
//!   `observer_compute_collision_radius`,
//!   `observer_fix_focus_position_to_safe_position`,
//!   `observer_fix_point_for_collision`, `observer_update_collision_distance`,
//!   `observer_clamp_to_water_surface`, `observer_handle_camera_collision`,
//!   `observer_update_collision`, `observer_update`
//! - `source/math/real_math.cpp`, `source/math/matrix_math.cpp`,
//!   `source/render/render_lens_flares.cpp`
//!
//! Recorded missing browser/asset dependencies:
//! 1. `collision_test_point` (`source/physics/collisions.cpp:278`) depends on
//!    solid BSP leaf queries (`bsp3d_test_point`), unavailable in the triangle
//!    BVH `CollisionMesh` (delegates to `follow_obstacle::h3_follow_point_solid`).
//! 2. `water_physics_get_depth_at_point` has no browser water volumes and
//!    returns Halo 3's no-water sentinel `-FLT_MAX`.
//! 3. `biped_compute_lean` and `observer_apply_camera_effect` (weapon/player
//!    camera shake matrices) are not wired into this transition module.
//! 4. `matrix4x3_compute_product` (`source/math/matrix_math.cpp:63`) uses Xbox
//!    360 VMX128 intrinsics and is adapted at the scalar boundary (matching
//!    `seat_ik.cpp.in`).

use std::ffi::c_void;

use crate::{bvh::CollisionMesh, math::Vec3};

pub const CAMERA_MODE_FOLLOWING: i32 = 0;
pub const CAMERA_MODE_FIRST_PERSON: i32 = 3;

pub const PERSPECTIVE_FIRST_PERSON: i32 = 0;
pub const PERSPECTIVE_THIRD_PERSON: i32 = 1;

pub const SEAT_STATE_NONE: i32 = 0;
pub const SEAT_STATE_ENTERING: i32 = 1;
pub const SEAT_STATE_SEATED: i32 = 2;
pub const SEAT_STATE_EXITING: i32 = 3;
pub const SEAT_STATE_THIRD_PERSON_WEAPON: i32 = 4;

// source/units/motor_enums.h::e_motor_program
pub const MOTOR_PROGRAM_NONE: i32 = -1;
pub const MOTOR_PROGRAM_GROUND: i32 = 0;
pub const MOTOR_PROGRAM_AIRBORNE: i32 = 1;
pub const MOTOR_PROGRAM_DEAD: i32 = 2;
pub const MOTOR_PROGRAM_BIPED_VEHICLE: i32 = 3;
pub const MOTOR_PROGRAM_FLYING: i32 = 4;
pub const MOTOR_PROGRAM_PERCH: i32 = 5;
pub const MOTOR_PROGRAM_BUNKER: i32 = 6;
pub const MOTOR_PROGRAM_CLIMB: i32 = 7;
pub const MOTOR_PROGRAM_LEAP: i32 = 8;
pub const MOTOR_PROGRAM_POSTURE: i32 = 9;
pub const MOTOR_PROGRAM_VEHICLE: i32 = 10;
pub const MOTOR_PROGRAM_CUSTOM_ANIMATION: i32 = 11;
pub const MOTOR_PROGRAM_PHASE: i32 = 12;
pub const MOTOR_PROGRAM_CREATURE_GROUND: i32 = 13;
pub const MOTOR_PROGRAM_CREATURE_FLYING: i32 = 14;
pub const MOTOR_PROGRAM_EFFECT_SCENERY: i32 = 15;

pub const DEFAULT_FOV_RAD: f32 = 1.22173047;
pub const DEFAULT_ENTER_TRANSITION_TIME: f32 = 0.55;
pub const DEFAULT_EXIT_TRANSITION_TIME: f32 = 0.5;

/// Caller-owned persistent POD state for `c_game_director`, its active
/// `c_first_person_camera` / `c_following_camera`, `s_following_camera_velocity`,
/// and `s_player_block` (`s_observer`). Pointer-free and ABI-identical across
/// native 64-bit and `wasm32-unknown-unknown`.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SeatCameraState {
    pub initialized: u32,
    pub camera_mode: i32,
    pub slot_perspective: i32,
    pub slot_camera_type: i32,
    pub blend: f32,
    pub camera_target: i32,
    pub camera_flags: u32,
    pub camera_state: i32,
    pub fp_fov: f32,
    pub fp_facing: [f32; 2],
    pub fp_orientation_enabled: u32,
    pub follow_yaw_offset: f32,
    pub follow_pitch_offset: f32,
    pub follow_focus_scale: f32,
    pub follow_accel_offset: [f32; 3],
    pub follow_last_unit_index: i32,
    pub follow_last_seat_index: i32,
    pub follow_crouching: u32,
    pub follow_tight_track: u32,
    pub follow_spare_flags: u32,
    pub vel_hist_valid: u32,
    pub vel_hist_time: i32,
    pub vel_hist_unit_index: i32,
    pub vel_hist_previous: [f32; 3],
    pub vel_hist_current: [f32; 3],
    pub previous_flags: u32,
    pub previous_position: [f32; 3],
    pub previous_focus_position: [f32; 3],
    pub previous_focus_offset: [f32; 2],
    pub previous_focus_distance: f32,
    pub previous_field_of_view: f32,
    pub previous_forward: [f32; 3],
    pub previous_up: [f32; 3],
    pub previous_velocity: [f32; 3],
    pub previous_focus_matrix: [f32; 13],
    pub previous_crosshair_type: i32,
    pub previous_parent_position: [f32; 3],
    pub previous_timer: f32,
    pub previous_ignore_object_indices: [i32; 2],
    pub previous_ignore_object_count: i32,
    pub previous_pill_base: [f32; 3],
    pub previous_pill_height: f32,
    pub previous_pill_width: f32,
    pub previous_parameter_flags: [u8; 8],
    pub previous_parameter_timers: [f32; 6],
    pub obs_updated: u8,
    pub obs_pending: u8,
    pub obs_using_matrix: u8,
    pub obs_focus_offset_in_view_space: u8,
    pub obs_interpolation: f32,
    pub obs_interpolation_rate: f32,
    pub obs_parent_object_index: i32,
    pub obs_parent_unit_index: i32,
    pub obs_result_valid: u32,
    pub focus_point: [f32; 3],
    pub focus_offset: [f32; 3],
    pub view_offset: [f32; 2],
    pub focus_distance: f32,
    pub field_of_view: f32,
    pub motion_forward: [f32; 3],
    pub motion_up: [f32; 3],
    pub matrix: [f32; 13],
    pub velocities: [f32; 13],
    pub accelerations: [f32; 13],
    pub coefficients_a: [f32; 13],
    pub coefficients_b: [f32; 13],
    pub coefficients_c: [f32; 13],
    pub coefficients_d: [f32; 13],
    pub coefficients_e: [f32; 13],
    pub coefficients_f: [f32; 13],
    pub displacements: [f32; 13],
    pub last_result_position: [f32; 3],
    pub last_result_forward: [f32; 3],
    pub last_result_up: [f32; 3],
    pub last_result_hfov: f32,
    pub last_result_vfov: f32,
    pub last_result_view_offset: [f32; 2],
    pub last_result_direction_error: f32,
}

impl Default for SeatCameraState {
    fn default() -> Self {
        Self::new()
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SeatCameraInput {
    pub dt: f32,
    pub sim_tick: i32,
    pub leftover_ticks: f32,
    pub refresh_rate: u32,
    pub frame_interpolation: u32,
    pub enter_transition_time: f32,
    pub exit_transition_time: f32,
    pub fov_scale: f32,
    pub default_fov: f32,
    pub crosshair_y: f32,
    pub unit_id: i32,
    pub unit_pos: [f32; 3],
    pub unit_eye: [f32; 3],
    pub unit_velocity: [f32; 3],
    pub unit_center_of_mass: [f32; 3],
    pub look_yaw: f32,
    pub look_pitch: f32,
    pub unit_fov: f32,
    pub zoom_level: i32,
    pub zoom_magnification: f32,
    pub weapon_fov_change_time: f32,
    pub weapon_uses_3p_camera: u32,
    pub biped_pill_radius: f32,
    pub biped_standing_height: f32,
    pub biped_crouching_height: f32,
    pub biped_crouched: u32,
    pub animation_state: i32,
    pub prefer_tight_track: u32,
    pub vehicle_id: i32,
    pub seat_index: i32,
    pub seat_flags: u32,
    pub vehicle_anchor: [f32; 3],
    pub vehicle_center_of_mass: [f32; 3],
    pub vehicle_velocity: [f32; 3],
    pub unit_forward: [f32; 3],
    pub unit_up: [f32; 3],
    pub unit_motor_program: i32,
    pub vehicle_forward: [f32; 3],
    pub vehicle_up: [f32; 3],
    pub vehicle_motor_program: i32,
    pub vehicle_type: i32,
    pub scout_camera_flags: u32,
    pub seat_marker_valid: u32,
    pub seat_marker_pos: [f32; 3],
    pub seat_marker_forward: [f32; 3],
    pub seat_marker_up: [f32; 3],
}

impl Default for SeatCameraInput {
    fn default() -> Self {
        Self {
            dt: 1.0 / 60.0,
            sim_tick: 0,
            leftover_ticks: 0.0,
            refresh_rate: 60,
            frame_interpolation: 1,
            enter_transition_time: DEFAULT_ENTER_TRANSITION_TIME,
            exit_transition_time: DEFAULT_EXIT_TRANSITION_TIME,
            fov_scale: 1.0,
            default_fov: DEFAULT_FOV_RAD,
            crosshair_y: 0.0,
            unit_id: 0,
            unit_pos: [0.0; 3],
            unit_eye: [0.0, 0.0, 0.62],
            unit_velocity: [0.0; 3],
            unit_center_of_mass: [0.0, 0.0, 0.35],
            look_yaw: 0.0,
            look_pitch: 0.0,
            unit_fov: DEFAULT_FOV_RAD,
            zoom_level: -1,
            zoom_magnification: 1.0,
            weapon_fov_change_time: 0.0,
            weapon_uses_3p_camera: 0,
            biped_pill_radius: 0.25,
            biped_standing_height: 0.7,
            biped_crouching_height: 0.5,
            biped_crouched: 0,
            animation_state: 0,
            prefer_tight_track: 0,
            vehicle_id: -1,
            seat_index: -1,
            seat_flags: 0,
            vehicle_anchor: [0.0; 3],
            vehicle_center_of_mass: [0.0; 3],
            vehicle_velocity: [0.0; 3],
            unit_forward: [1.0, 0.0, 0.0],
            unit_up: [0.0, 0.0, 1.0],
            unit_motor_program: MOTOR_PROGRAM_GROUND,
            vehicle_forward: [1.0, 0.0, 0.0],
            vehicle_up: [0.0, 0.0, 1.0],
            vehicle_motor_program: MOTOR_PROGRAM_VEHICLE,
            vehicle_type: -1,
            scout_camera_flags: 0,
            seat_marker_valid: 0,
            seat_marker_pos: [0.0; 3],
            seat_marker_forward: [1.0, 0.0, 0.0],
            seat_marker_up: [0.0, 0.0, 1.0],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SeatCameraOutput {
    pub position: [f32; 3],
    pub focus_position: [f32; 3],
    pub forward: [f32; 3],
    pub up: [f32; 3],
    pub motion_forward: [f32; 3],
    pub motion_up: [f32; 3],
    pub velocity: [f32; 3],
    pub horizontal_fov: f32,
    pub vertical_fov: f32,
    pub view_offset_vertical: f32,
    pub focus_distance: f32,
    pub direction_error: f32,
    pub blend: f32,
    pub parameter_timers: [f32; 6],
    pub camera_mode: i32,
    pub effective_perspective: i32,
    pub post_step_perspective: i32,
    pub transitioning: u32,
}

const _: () = assert!(std::mem::size_of::<SeatCameraState>() == 1008);
const _: () = assert!(std::mem::size_of::<SeatCameraInput>() == 296);
const _: () = assert!(std::mem::size_of::<SeatCameraOutput>() == 148);

extern "C" {
    fn h3_seat_camera_reset(state: *mut SeatCameraState);
    fn h3_seat_camera_desired_perspective(
        mounted: i32,
        seat_flags: u32,
        animation_state: i32,
        weapon_3p: i32,
        out_seat_state: *mut i32,
    ) -> i32;
    fn h3_seat_camera_step(
        state: *mut SeatCameraState,
        input: *const SeatCameraInput,
        track_points: *const [f32; 6],
        track_count: i32,
        accel: *const [f32; 19],
        world: *const c_void,
        output: *mut SeatCameraOutput,
    );
}

impl SeatCameraState {
    pub fn new() -> Self {
        let s = std::mem::MaybeUninit::<Self>::zeroed();
        // SAFETY: `SeatCameraState` is a plain C POD struct initialized to zero.
        unsafe { s.assume_init() }
    }

    pub fn reset(&mut self) {
        unsafe { h3_seat_camera_reset(self) };
    }

    pub fn is_transitioning(&self) -> bool {
        self.initialized != 0
            && (self.blend > 0.0
                || self.previous_parameter_timers.iter().any(|&t| t > 0.0))
    }

    pub fn step(
        &mut self,
        input: &SeatCameraInput,
        track: &[[f32; 6]],
        accel: Option<&[f32; 19]>,
        world: Option<&CollisionMesh>,
    ) -> SeatCameraOutput {
        let mut out = SeatCameraOutput::default();
        let track_ptr = if track.is_empty() {
            std::ptr::null()
        } else {
            track.as_ptr()
        };
        let accel_ptr = accel.map_or(std::ptr::null(), std::ptr::from_ref);
        let world_ptr = world.map_or(std::ptr::null(), |w| std::ptr::from_ref(w).cast());
        unsafe {
            h3_seat_camera_step(
                self,
                input,
                track_ptr,
                track.len() as i32,
                accel_ptr,
                world_ptr,
                &mut out,
            );
        }
        out
    }
}

impl SeatCameraOutput {
    #[inline]
    pub fn pos(&self) -> Vec3 {
        Vec3::new(self.position[0], self.position[1], self.position[2])
    }

    #[inline]
    pub fn focus(&self) -> Vec3 {
        Vec3::new(
            self.focus_position[0],
            self.focus_position[1],
            self.focus_position[2],
        )
    }

    #[inline]
    pub fn motion_fwd(&self) -> Vec3 {
        Vec3::new(
            self.motion_forward[0],
            self.motion_forward[1],
            self.motion_forward[2],
        )
    }

    #[inline]
    pub fn result_fwd(&self) -> Vec3 {
        Vec3::new(self.forward[0], self.forward[1], self.forward[2])
    }

    #[inline]
    pub fn motion_yaw_pitch(&self) -> (f32, f32) {
        let f = self.motion_fwd();
        let yaw = f.y.atan2(f.x);
        let pitch = f.z.atan2(f.x.hypot(f.y));
        (yaw, pitch)
    }

    #[inline]
    pub fn is_third_person(&self) -> bool {
        self.effective_perspective == PERSPECTIVE_THIRD_PERSON
    }

    #[inline]
    pub fn is_transitioning(&self) -> bool {
        self.transitioning != 0
    }
}

/// Query Halo 3's `director_game_desired_perspective` directly.
pub fn desired_perspective(
    mounted: bool,
    seat_flags: u32,
    animation_state: i32,
    weapon_3p: bool,
) -> (i32, i32) {
    let mut seat_state = 0;
    let perspective = unsafe {
        h3_seat_camera_desired_perspective(
            i32::from(mounted),
            seat_flags,
            animation_state,
            i32::from(weapon_3p),
            &mut seat_state,
        )
    };
    (perspective, seat_state)
}


/// Control points hold the forward vector and position used by camera_track_splut.
#[derive(Clone,Debug,serde::Deserialize)]
pub struct Track {
    pub camera: Vec<[f32;6]>,
    pub acceleration: Option<[f32;19]>,
}

extern "C" {
    fn h3_mover_has_variable_camera_up(motor_program: i32) -> i32;
    fn h3_vehicle_camera_policy(vehicle_type: i32, scout_flags: u8) -> u32;
}

/// Query Halo 3's `source/motor/mover_inline.h::mover_has_variable_camera_up`
/// directly via `mover_get_motor_program`.
pub fn mover_has_variable_camera_up(motor_program: i32) -> bool {
    unsafe { h3_mover_has_variable_camera_up(motor_program) != 0 }
}

pub fn vehicle_policy(vehicle_type: i32, scout_flags: u8) -> (u32, u32) {
    let flags = unsafe { h3_vehicle_camera_policy(vehicle_type, scout_flags) };
    (flags & 1, (flags >> 1) & 1)
}
