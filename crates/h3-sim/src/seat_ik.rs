//! Original Halo 3 seated vehicle & weapon inverse kinematics.
//!
//! Compiles unmodified routines via `crates/h3-sim/native/seat_ik.cpp.in` from:
//! - `source/math/real_math.cpp` (`real_vector3d_build_axes_from_vectors`,
//!   `real_vector3d_build_axes_from_forward_and_left`,
//!   `matrix4x3_inverse_kinematics_adjust_matrices_new`)
//! - `source/math/matrix_math.cpp` (`matrix3x3_rotation_from_quaternion`,
//!   `matrix4x3_from_point_and_quaternion`, `matrix4x3_transform_point`,
//!   `matrix4x3_inverse`, `matrix4x3_identity`,
//!   `matrix4x3_from_point_and_nonaxial_forward_and_left`,
//!   `matrix4x3_from_point_and_nonaxial_vectors`)
//! - `source/models/models.cpp` (`model_adjust_node_matrices_children_recursive`)
//! - `source/models/render_models.cpp` (`render_model_find_marker_group_by_name`,
//!   `render_model_get_markers_by_group_index`)
//! - `source/animations/animation_definitions.cpp` (`find_next_mode_ik_point`,
//!   `find_next_weapon_ik_point`)
//! - `source/units/unit_animation.cpp` (`unit_animation_allows_playback_adjustment`,
//!   `unit_animation_allows_weapon_ik`)
//! - `source/units/bipeds.cpp` (`unit_animation_allows_vehicle_ik`,
//!   `biped_process_ik`, `process_mode_ik`, `biped_apply_inverse_kinematics`)
//! - `source/animations/animation_manager.cpp` (`animation_manager_apply_vehicle_ik`)

use std::ffi::c_void;

pub const MAX_NODES: usize = 32;
pub const MAX_POINTS: usize = 16;
pub const MAX_MARKERS: usize = 16;

pub const PLAYBACK_DISABLE_VEHICLE_IK: u16 = 1 << 2;
pub const PLAYBACK_DISABLE_WEAPON_IK: u16 = 1 << 3;
pub const PLAYBACK_FORCE_WEAPON_IK_ON: u16 = 1 << 7;

pub const STRING_ID_INVALID: i32 = -1;
pub const STRING_ID_IDLE: i32 = 12;
pub const STRING_ID_FIRE_1: i32 = 6;
pub const STRING_ID_EXIT: i32 = 85;
pub const STRING_ID_BOARD: i32 = 184;
pub const STRING_ID_EJECTION: i32 = 185;

extern "C" {
    pub fn h3_seat_ik_allows_vehicle_ik(
        has_parent_seat: bool,
        entering: bool,
        state_id: i32,
        state_anim_flags: u16,
        action_anim_flags: u16,
    ) -> bool;

    pub fn h3_seat_ik_allows_weapon_ik(
        entering: bool,
        dual_wielding: bool,
        state_id: i32,
        action_id: i32,
        state_anim_flags: u16,
        action_anim_flags: u16,
    ) -> bool;

    pub fn h3_seat_ik_apply_single(
        node_count: i32,
        parent_indices: *const i16,
        first_child: *const i16,
        next_sibling: *const i16,
        node_index: i32,
        basis_mat16: *const f32,
        target_mat16: *const f32,
        weight: f32,
        node_matrices_16: *mut f32,
    );

    #[allow(clippy::too_many_arguments)]
    pub fn h3_seat_ik_run_pass(
        is_weapon_ik: bool,
        weight: f32,
        node_count: i32,
        parent_indices: *const i16,
        first_child: *const i16,
        next_sibling: *const i16,
        point_count: i32,
        point_marker_ids: *const i32,
        point_attach_ids: *const i32,
        biped_marker_count: i32,
        biped_marker_ids: *const i32,
        biped_marker_nodes: *const i16,
        biped_marker_pos3: *const f32,
        biped_marker_quat4: *const f32,
        target_marker_count: i32,
        target_marker_ids: *const i32,
        target_marker_mat16: *const f32,
        node_matrices_16: *mut f32,
    ) -> i32;

    pub fn h3_seat_ik_scratch_ptr() -> *mut c_void;

    pub fn h3_seat_ik_run_pass_scratch(
        is_weapon_ik: bool,
        weight: f32,
        node_count: i32,
        point_count: i32,
        biped_marker_count: i32,
        target_marker_count: i32,
    ) -> i32;
}

#[cfg_attr(target_arch="wasm32", export_name="sim_seat_ik_allows_vehicle_ik")]
pub extern "C" fn allows_vehicle_ik(
    has_parent_seat: bool,
    entering: bool,
    state_id: i32,
    state_anim_flags: u16,
    action_anim_flags: u16,
) -> bool {
    unsafe {
        h3_seat_ik_allows_vehicle_ik(
            has_parent_seat,
            entering,
            state_id,
            state_anim_flags,
            action_anim_flags,
        )
    }
}

#[cfg_attr(target_arch="wasm32", export_name="sim_seat_ik_allows_weapon_ik")]
pub extern "C" fn allows_weapon_ik(
    entering: bool,
    dual_wielding: bool,
    state_id: i32,
    action_id: i32,
    state_anim_flags: u16,
    action_anim_flags: u16,
) -> bool {
    unsafe {
        h3_seat_ik_allows_weapon_ik(
            entering,
            dual_wielding,
            state_id,
            action_id,
            state_anim_flags,
            action_anim_flags,
        )
    }
}

#[allow(clippy::too_many_arguments)]
pub fn apply_single(
    parent_indices: &[i16],
    first_child: &[i16],
    next_sibling: &[i16],
    node_index: usize,
    basis_mat16: &[f32; 16],
    target_mat16: &[f32; 16],
    weight: f32,
    node_matrices_16: &mut [f32],
) {
    let n = parent_indices.len();
    assert_eq!(first_child.len(), n);
    assert_eq!(next_sibling.len(), n);
    assert!(n <= MAX_NODES && node_index < n && node_matrices_16.len() >= n * 16);
    unsafe {
        h3_seat_ik_apply_single(
            n as i32,
            parent_indices.as_ptr(),
            first_child.as_ptr(),
            next_sibling.as_ptr(),
            node_index as i32,
            basis_mat16.as_ptr(),
            target_mat16.as_ptr(),
            weight,
            node_matrices_16.as_mut_ptr(),
        );
    }
}

#[cfg_attr(target_arch="wasm32", export_name="sim_seat_ik_scratch_ptr")]
pub extern "C" fn scratch_ptr() -> *mut c_void {
    unsafe { h3_seat_ik_scratch_ptr() }
}

#[cfg_attr(target_arch="wasm32", export_name="sim_seat_ik_run_pass_scratch")]
pub extern "C" fn run_pass_scratch(
    is_weapon_ik: bool,
    weight: f32,
    node_count: i32,
    point_count: i32,
    biped_marker_count: i32,
    target_marker_count: i32,
) -> i32 {
    unsafe {
        h3_seat_ik_run_pass_scratch(
            is_weapon_ik,
            weight,
            node_count,
            point_count,
            biped_marker_count,
            target_marker_count,
        )
    }
}
