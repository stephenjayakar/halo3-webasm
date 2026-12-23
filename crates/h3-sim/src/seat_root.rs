//! Original Halo 3 vehicle seat entry, boarding, and exit root-blending pipeline.
//!
//! Compiles unmodified routines via `crates/h3-sim/native/seat_root.cpp.in` from:
//! - `source/motor/motor_animation.cpp` (`motor_task_enter_seat_internal`,
//!   `motor_animation_fix_pill`, `motor_animation_set_mode_weapons_and_state`,
//!   `motor_animation_recommend_state_change_settings`,
//!   `motor_enter_seat_object_reset_interpolation`)
//! - `source/objects/objects.cpp` (`object_can_interpolate`,
//!   `object_start_interpolation`, `object_compute_origin_matrix`,
//!   `object_detach_from_node`, `internal_object_compute_animated_node_orientations`,
//!   `object_compute_node_matrices_non_recursive`)
//! - `source/objects/object_types.cpp` (`object_type_preprocess_node_orientations`)
//! - `source/animations/animation_interpolation.{h,cpp}` (`c_interpolator_control`,
//!   `k_standard_interpolation_time`, `ease_in_ease_out`, `update`, `get_ratio`, `set_status`)
//! - `source/animations/animation_manager.cpp` (`c_animation_manager::start_interpolation`,
//!   `animation_manager_update_interpolator`)
//! - `source/units/unit_animation.cpp` (`unit_animation_compute_interpolation_time`)
//! - `port/app/features/high_hz_interpolation.cpp` (`tick_blend_fraction`)
//! - `source/math/real_math.cpp` (`orientation_interpolate`, `quaternions_interpolate`,
//!   `quaternion_normalize`)
//! - `source/math/matrix_math.cpp` (`matrix3x3_rotation_from_quaternion`,
//!   `matrix3x3_rotation_to_quaternion`, `matrix4x3_from_orientation`,
//!   `matrix4x3_to_orientation`, `matrix4x3_inverse`, `matrix4x3_rotation_from_vectors`,
//!   `matrix4x3_identity`)

use std::ffi::c_void;

pub const MAX_NODES: usize = 32;
pub const MAX_SLOTS: usize = 16;

pub const MODE_CURRENT: i32 = 226;
pub const MODE_COMBAT: i32 = 138;
pub const STATE_IDLE: i32 = 12;
pub const STATE_AIRBORNE: i32 = 31;
pub const STATE_ENTER: i32 = 84;
pub const STATE_EXIT: i32 = 85;
pub const STATE_BOARD: i32 = 184;
pub const STATE_EJECTION: i32 = 185;
pub const STATE_ENTER_A: i32 = 660;
pub const STATE_EXIT_AND_DETACH: i32 = 1190;

#[derive(Clone, Copy, Debug, Default)]
pub struct SeatRootStatus {
    pub enabled: bool,
    pub finished: bool,
    pub time: f32,
    pub duration: f32,
    pub ratio: f32,
    pub attached: bool,
    pub pill_pos: [f32; 3],
    pub pill_forward: [f32; 3],
    pub orig_root_pos: [f32; 3],
    pub orig_root_scale: f32,
    pub orig_root_quat: [f32; 4],
}

impl SeatRootStatus {
    pub fn from_raw(status16: &[f32; 16], orig_quat4: &[f32; 4]) -> Self {
        Self {
            enabled: status16[0] > 0.5,
            finished: status16[1] > 0.5,
            time: status16[2],
            duration: status16[3],
            ratio: status16[4],
            attached: status16[5] > 0.5,
            pill_pos: [status16[6], status16[7], status16[8]],
            pill_forward: [status16[9], status16[10], status16[11]],
            orig_root_pos: [status16[12], status16[13], status16[14]],
            orig_root_scale: status16[15],
            orig_root_quat: *orig_quat4,
        }
    }
}

extern "C" {
    pub fn h3_seat_root_state_size() -> usize;
    pub fn h3_seat_root_standard_interpolation_time() -> f32;
    pub fn h3_seat_root_compute_interpolation_time(
        unit_is_player: bool,
        force_standard: bool,
        current_state: i32,
        desired_state: i32,
        minimum_interpolation_time: f32,
    ) -> f32;

    pub fn h3_seat_root_init(
        st: *mut c_void,
        node_count: i32,
        parent_indices: *const i16,
        bind_root_pos3: *const f32,
        bind_root_quat4: *const f32,
        bind_root_inv_mat16: *const f32,
    );

    #[allow(clippy::too_many_arguments)]
    pub fn h3_seat_root_enter_seat(
        st: *mut c_void,
        seat_mat16: *const f32,
        pre_entry_root_world_mat16: *const f32,
        pre_entry_node_pos3: *const f32,
        pre_entry_node_quat4: *const f32,
        clip_pos3: *const f32,
        clip_quat4: *const f32,
        seat_label: i32,
        entrance_state: i32,
        skip_entrance_animation: bool,
        out_local_pos3: *mut f32,
        out_local_quat4: *mut f32,
        out_local_scale: *mut f32,
        out_world_mat16: *mut f32,
    ) -> bool;

    #[allow(clippy::too_many_arguments)]
    pub fn h3_seat_root_start_state(
        st: *mut c_void,
        seat_or_origin_mat16: *const f32,
        clip_pos3: *const f32,
        clip_quat4: *const f32,
        mode: i32,
        desired_state: i32,
        min_interpolation_time: f32,
        force_standard: bool,
        out_local_pos3: *mut f32,
        out_local_quat4: *mut f32,
        out_local_scale: *mut f32,
        out_world_mat16: *mut f32,
    ) -> bool;

    #[allow(clippy::too_many_arguments)]
    pub fn h3_seat_root_exit_seat(
        st: *mut c_void,
        final_seat_mat16: *const f32,
        exit_clip_pos3: *const f32,
        exit_clip_quat4: *const f32,
        ground_clip_pos3: *const f32,
        ground_clip_quat4: *const f32,
        desired_ground_mode: i32,
        desired_ground_state: i32,
        out_local_pos3: *mut f32,
        out_local_quat4: *mut f32,
        out_local_scale: *mut f32,
        out_world_mat16: *mut f32,
    ) -> bool;

    #[allow(clippy::too_many_arguments)]
    pub fn h3_seat_root_tick(
        st: *mut c_void,
        step_interpolator: bool,
        seat_or_origin_mat16: *const f32,
        clip_pos3: *const f32,
        clip_quat4: *const f32,
        out_local_pos3: *mut f32,
        out_local_quat4: *mut f32,
        out_local_scale: *mut f32,
        out_world_mat16: *mut f32,
    ) -> bool;

    pub fn h3_seat_root_present(
        st: *mut c_void,
        display_alpha: f32,
        out_local_pos3: *mut f32,
        out_local_quat4: *mut f32,
        out_local_scale: *mut f32,
        out_world_mat16: *mut f32,
    ) -> bool;

    pub fn h3_seat_root_seed_pose(
        st: *mut c_void,
        seat_or_origin_mat16: *const f32,
        pose_pos3: *const f32,
        pose_quat4: *const f32,
    ) -> bool;

    pub fn h3_seat_root_reset_interpolation(st: *mut c_void);

    pub fn h3_seat_root_get_status(
        st: *const c_void,
        out_status16: *mut f32,
        out_orig_root_quat4: *mut f32,
    );

    pub fn h3_seat_root_scratch_ptr() -> *mut c_void;
    pub fn h3_seat_root_slot_init_scratch(slot: i32, node_count: i32, has_bind_inv: bool) -> bool;
    pub fn h3_seat_root_slot_enter_scratch(
        slot: i32,
        seat_label: i32,
        entrance_state: i32,
        skip_entrance_animation: bool,
        has_pre_entry_pose: bool,
    ) -> bool;
    pub fn h3_seat_root_slot_state_scratch(
        slot: i32,
        mode: i32,
        desired_state: i32,
        min_interpolation_time: f32,
        force_standard: bool,
        update_mat: bool,
    ) -> bool;
    pub fn h3_seat_root_slot_exit_scratch(
        slot: i32,
        desired_ground_mode: i32,
        desired_ground_state: i32,
        has_exit_pose: bool,
        update_seat_mat: bool,
    ) -> bool;
    pub fn h3_seat_root_slot_tick_scratch(
        slot: i32,
        step_interpolator: bool,
        update_mat: bool,
    ) -> bool;
    pub fn h3_seat_root_slot_present_scratch(slot: i32, display_alpha: f32) -> bool;
    pub fn h3_seat_root_slot_seed_pose_scratch(slot: i32, update_mat: bool) -> bool;
    pub fn h3_seat_root_slot_reset_interp_scratch(slot: i32);
    pub fn h3_seat_root_slot_status_scratch(slot: i32);
}

#[derive(Clone)]
pub struct SeatRootBlender {
    storage: Vec<u64>,
    node_count: usize,
}

impl SeatRootBlender {
    pub fn new(
        parent_indices: &[i16],
        bind_root_pos: [f32; 3],
        bind_root_quat: [f32; 4],
        bind_root_inv_mat16: Option<&[f32; 16]>,
    ) -> Self {
        let node_count = parent_indices.len();
        assert!(node_count > 0 && node_count <= MAX_NODES);
        let bytes = unsafe { h3_seat_root_state_size() };
        let words = bytes.div_ceil(8);
        let mut storage = vec![0u64; words];
        unsafe {
            h3_seat_root_init(
                storage.as_mut_ptr() as *mut c_void,
                node_count as i32,
                parent_indices.as_ptr(),
                bind_root_pos.as_ptr(),
                bind_root_quat.as_ptr(),
                bind_root_inv_mat16.map_or(std::ptr::null(), |m| m.as_ptr()),
            );
        }
        Self { storage, node_count }
    }

    pub fn node_count(&self) -> usize {
        self.node_count
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enter_seat(
        &mut self,
        seat_mat16: &[f32; 16],
        pre_entry_root_world_mat16: &[f32; 16],
        pre_entry_pose: Option<(&[f32], &[f32])>,
        clip_pos3: &[f32],
        clip_quat4: &[f32],
        seat_label: i32,
        entrance_state: i32,
        skip_entrance_animation: bool,
        out_local_pos3: &mut [f32],
        out_local_quat4: &mut [f32],
        out_world_mat16: &mut [f32],
    ) -> bool {
        let n = self.node_count;
        assert!(clip_pos3.len() >= n * 3 && clip_quat4.len() >= n * 4);
        assert!(out_local_pos3.len() >= n * 3 && out_local_quat4.len() >= n * 4);
        assert!(out_world_mat16.len() >= n * 16);
        let (pre_p, pre_q) = match pre_entry_pose {
            Some((p, q)) => {
                assert!(p.len() >= n * 3 && q.len() >= n * 4);
                (p.as_ptr(), q.as_ptr())
            }
            None => (std::ptr::null(), std::ptr::null()),
        };
        unsafe {
            h3_seat_root_enter_seat(
                self.storage.as_mut_ptr() as *mut c_void,
                seat_mat16.as_ptr(),
                pre_entry_root_world_mat16.as_ptr(),
                pre_p,
                pre_q,
                clip_pos3.as_ptr(),
                clip_quat4.as_ptr(),
                seat_label,
                entrance_state,
                skip_entrance_animation,
                out_local_pos3.as_mut_ptr(),
                out_local_quat4.as_mut_ptr(),
                std::ptr::null_mut(),
                out_world_mat16.as_mut_ptr(),
            )
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_state(
        &mut self,
        seat_or_origin_mat16: Option<&[f32; 16]>,
        clip_pos3: &[f32],
        clip_quat4: &[f32],
        mode: i32,
        desired_state: i32,
        min_interpolation_time: f32,
        force_standard: bool,
        out_local_pos3: &mut [f32],
        out_local_quat4: &mut [f32],
        out_world_mat16: &mut [f32],
    ) -> bool {
        let n = self.node_count;
        assert!(clip_pos3.len() >= n * 3 && clip_quat4.len() >= n * 4);
        assert!(out_local_pos3.len() >= n * 3 && out_local_quat4.len() >= n * 4);
        assert!(out_world_mat16.len() >= n * 16);
        unsafe {
            h3_seat_root_start_state(
                self.storage.as_mut_ptr() as *mut c_void,
                seat_or_origin_mat16.map_or(std::ptr::null(), |m| m.as_ptr()),
                clip_pos3.as_ptr(),
                clip_quat4.as_ptr(),
                mode,
                desired_state,
                min_interpolation_time,
                force_standard,
                out_local_pos3.as_mut_ptr(),
                out_local_quat4.as_mut_ptr(),
                std::ptr::null_mut(),
                out_world_mat16.as_mut_ptr(),
            )
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn exit_seat(
        &mut self,
        final_seat_mat16: Option<&[f32; 16]>,
        exit_pose: Option<(&[f32], &[f32])>,
        ground_clip_pos3: &[f32],
        ground_clip_quat4: &[f32],
        desired_ground_mode: i32,
        desired_ground_state: i32,
        out_local_pos3: &mut [f32],
        out_local_quat4: &mut [f32],
        out_world_mat16: &mut [f32],
    ) -> bool {
        let n = self.node_count;
        assert!(ground_clip_pos3.len() >= n * 3 && ground_clip_quat4.len() >= n * 4);
        assert!(out_local_pos3.len() >= n * 3 && out_local_quat4.len() >= n * 4);
        assert!(out_world_mat16.len() >= n * 16);
        let (ex_p, ex_q) = match exit_pose {
            Some((p, q)) => {
                assert!(p.len() >= n * 3 && q.len() >= n * 4);
                (p.as_ptr(), q.as_ptr())
            }
            None => (std::ptr::null(), std::ptr::null()),
        };
        unsafe {
            h3_seat_root_exit_seat(
                self.storage.as_mut_ptr() as *mut c_void,
                final_seat_mat16.map_or(std::ptr::null(), |m| m.as_ptr()),
                ex_p,
                ex_q,
                ground_clip_pos3.as_ptr(),
                ground_clip_quat4.as_ptr(),
                desired_ground_mode,
                desired_ground_state,
                out_local_pos3.as_mut_ptr(),
                out_local_quat4.as_mut_ptr(),
                std::ptr::null_mut(),
                out_world_mat16.as_mut_ptr(),
            )
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn tick(
        &mut self,
        step_interpolator: bool,
        seat_or_origin_mat16: Option<&[f32; 16]>,
        clip_pos3: &[f32],
        clip_quat4: &[f32],
        out_local_pos3: &mut [f32],
        out_local_quat4: &mut [f32],
        out_world_mat16: &mut [f32],
    ) -> bool {
        let n = self.node_count;
        assert!(clip_pos3.len() >= n * 3 && clip_quat4.len() >= n * 4);
        assert!(out_local_pos3.len() >= n * 3 && out_local_quat4.len() >= n * 4);
        assert!(out_world_mat16.len() >= n * 16);
        unsafe {
            h3_seat_root_tick(
                self.storage.as_mut_ptr() as *mut c_void,
                step_interpolator,
                seat_or_origin_mat16.map_or(std::ptr::null(), |m| m.as_ptr()),
                clip_pos3.as_ptr(),
                clip_quat4.as_ptr(),
                out_local_pos3.as_mut_ptr(),
                out_local_quat4.as_mut_ptr(),
                std::ptr::null_mut(),
                out_world_mat16.as_mut_ptr(),
            )
        }
    }

    pub fn present(
        &mut self,
        display_alpha: f32,
        out_local_pos3: &mut [f32],
        out_local_quat4: &mut [f32],
        out_world_mat16: &mut [f32],
    ) -> bool {
        let n = self.node_count;
        assert!(out_local_pos3.len() >= n * 3 && out_local_quat4.len() >= n * 4);
        assert!(out_world_mat16.len() >= n * 16);
        unsafe {
            h3_seat_root_present(
                self.storage.as_mut_ptr() as *mut c_void,
                display_alpha,
                out_local_pos3.as_mut_ptr(),
                out_local_quat4.as_mut_ptr(),
                std::ptr::null_mut(),
                out_world_mat16.as_mut_ptr(),
            )
        }
    }

    pub fn seed_pose(
        &mut self,
        seat_or_origin_mat16: Option<&[f32; 16]>,
        pose_pos3: &[f32],
        pose_quat4: &[f32],
    ) -> bool {
        let n = self.node_count;
        assert!(pose_pos3.len() >= n * 3 && pose_quat4.len() >= n * 4);
        unsafe {
            h3_seat_root_seed_pose(
                self.storage.as_mut_ptr() as *mut c_void,
                seat_or_origin_mat16.map_or(std::ptr::null(), |m| m.as_ptr()),
                pose_pos3.as_ptr(),
                pose_quat4.as_ptr(),
            )
        }
    }

    pub fn reset_interpolation(&mut self) {
        unsafe { h3_seat_root_reset_interpolation(self.storage.as_mut_ptr() as *mut c_void) }
    }

    pub fn status(&self) -> SeatRootStatus {
        let mut s = [0.0f32; 16];
        let mut q = [0.0f32; 4];
        unsafe {
            h3_seat_root_get_status(
                self.storage.as_ptr() as *const c_void,
                s.as_mut_ptr(),
                q.as_mut_ptr(),
            );
        }
        SeatRootStatus::from_raw(&s, &q)
    }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_standard_interpolation_time")]
pub extern "C" fn standard_interpolation_time() -> f32 {
    unsafe { h3_seat_root_standard_interpolation_time() }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_compute_interpolation_time")]
pub extern "C" fn compute_interpolation_time(
    unit_is_player: bool,
    force_standard: bool,
    current_state: i32,
    desired_state: i32,
    minimum_interpolation_time: f32,
) -> f32 {
    unsafe {
        h3_seat_root_compute_interpolation_time(
            unit_is_player,
            force_standard,
            current_state,
            desired_state,
            minimum_interpolation_time,
        )
    }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_scratch_ptr")]
pub extern "C" fn scratch_ptr() -> *mut c_void {
    unsafe { h3_seat_root_scratch_ptr() }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_init_scratch")]
pub extern "C" fn slot_init_scratch(slot: i32, node_count: i32, has_bind_inv: bool) -> bool {
    unsafe { h3_seat_root_slot_init_scratch(slot, node_count, has_bind_inv) }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_enter_scratch")]
pub extern "C" fn slot_enter_scratch(
    slot: i32,
    seat_label: i32,
    entrance_state: i32,
    skip_entrance_animation: bool,
    has_pre_entry_pose: bool,
) -> bool {
    unsafe {
        h3_seat_root_slot_enter_scratch(
            slot,
            seat_label,
            entrance_state,
            skip_entrance_animation,
            has_pre_entry_pose,
        )
    }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_state_scratch")]
pub extern "C" fn slot_state_scratch(
    slot: i32,
    mode: i32,
    desired_state: i32,
    min_interpolation_time: f32,
    force_standard: bool,
    update_mat: bool,
) -> bool {
    unsafe {
        h3_seat_root_slot_state_scratch(
            slot,
            mode,
            desired_state,
            min_interpolation_time,
            force_standard,
            update_mat,
        )
    }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_exit_scratch")]
pub extern "C" fn slot_exit_scratch(
    slot: i32,
    desired_ground_mode: i32,
    desired_ground_state: i32,
    has_exit_pose: bool,
    update_seat_mat: bool,
) -> bool {
    unsafe {
        h3_seat_root_slot_exit_scratch(
            slot,
            desired_ground_mode,
            desired_ground_state,
            has_exit_pose,
            update_seat_mat,
        )
    }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_tick_scratch")]
pub extern "C" fn slot_tick_scratch(
    slot: i32,
    step_interpolator: bool,
    update_mat: bool,
) -> bool {
    unsafe { h3_seat_root_slot_tick_scratch(slot, step_interpolator, update_mat) }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_present_scratch")]
pub extern "C" fn slot_present_scratch(slot: i32, display_alpha: f32) -> bool {
    unsafe { h3_seat_root_slot_present_scratch(slot, display_alpha) }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_seed_pose_scratch")]
pub extern "C" fn slot_seed_pose_scratch(slot: i32, update_mat: bool) -> bool {
    unsafe { h3_seat_root_slot_seed_pose_scratch(slot, update_mat) }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_reset_interp_scratch")]
pub extern "C" fn slot_reset_interp_scratch(slot: i32) {
    unsafe { h3_seat_root_slot_reset_interp_scratch(slot) }
}

#[cfg_attr(target_arch = "wasm32", export_name = "sim_seat_root_slot_status_scratch")]
pub extern "C" fn slot_status_scratch(slot: i32) {
    unsafe { h3_seat_root_slot_status_scratch(slot) }
}
