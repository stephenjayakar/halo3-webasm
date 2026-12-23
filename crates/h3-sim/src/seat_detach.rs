//! Original Halo 3 vehicle seat exit & turret detachment controller.
//!
//! Compiles unmodified routines via `crates/h3-sim/native/seat_detach.cpp.in` from:
//! - `source/game/players.cpp` (`players_submit_seat_flag`, `player_submit_actions` exit & detach gates)
//! - `source/motor/action_system.cpp` (`g_action_usage_definitions` priority & flag table)
//! - `source/motor/mover.cpp` (`mover_is_in_entering_state`)
//! - `source/motor/motor_animation.cpp` (`motor_animation_base_channel_time`,
//!   `motor_animation_action_allow_interruption`, `motor_task_allow`,
//!   `motor_animation_try_and_exit_seat`)
//! - `source/motor/actions.cpp` (`unit_action_vehicle_exit_and_detach_submit`,
//!   `unit_action_vehicle_exit_submit`)
//! - `source/motor/motor_tasks_common.cpp` (`motor_tasks_common_motor_task_exit_seat`,
//!   `unit_exit_submit`, `unit_exit_finished`)
//! - `source/animations/animation_definitions.cpp`
//!   (`c_model_animation::get_playback_ratio_from_frame_position`)
//! - `source/units/units.cpp` (`unit_perform_detach_and_damage`,
//!   `units_inventory_get_free_index`, `unit_weapon_next_index`,
//!   `unit_add_weapon_to_inventory` silent addition branch)
//! - `source/interface/chud/chud_messaging.cpp`
//!   (`chud_post_action_response` in-seat prompt priority)

use std::ffi::c_void;

pub const ACTION_NONE: i32 = -1;
pub const ACTION_VEHICLE_EXIT: i32 = 13;
pub const ACTION_VEHICLE_EXIT_AND_DETACH: i32 = 14;
pub const ACTION_VEHICLE_EJECTION: i32 = 15;
pub const ACTION_VEHICLE_BOARD: i32 = 16;
pub const ACTION_VEHICLE_ENTER: i32 = 17;
pub const ACTION_VEHICLE_EXIT_IMMEDIATE: i32 = 20;

pub const STATE_IDLE: i32 = 12;
pub const STATE_ENTER: i32 = 84;
pub const STATE_EXIT: i32 = 85;
pub const STATE_BOARD: i32 = 184;
pub const STATE_EJECTION: i32 = 185;
pub const STATE_ENTER_A: i32 = 660;
pub const STATE_EXIT_AND_DETACH: i32 = 1190;

pub const SEAT_FLAG_DRIVER_BIT: u32 = 2;
pub const SEAT_FLAG_GUNNER_BIT: u32 = 3;
pub const SEAT_FLAG_BOARDING_BIT: u32 = 11;
pub const SEAT_FLAG_ALLOW_DETACH_BIT: u32 = 22;
pub const SEAT_FLAG_EXIT_TO_GROUND_BIT: u32 = 24;

pub const PLAYER_ACTION_FLAG_USE_MELEE: u32 = 1 << 5;
pub const PLAYER_BUTTON_FLAG_ACTION_HELD: u16 = 1 << 1;
pub const PLAYER_BUTTON_FLAG_ACTION_PRESSED: u16 = 1 << 2;

pub const MOTOR_PROGRAM_NONE: i32 = -1;
pub const MOTOR_PROGRAM_GROUND: i32 = 0;
pub const MOTOR_PROGRAM_AIRBORNE: i32 = 1;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SubmitInput {
    pub action_flags_u32: u32,
    pub button_flags_u16: u16,
    pub _pad0: u16,
    pub seat_flags: u32,
    pub vehicle_unit_flags: u32,
    pub has_parent_seat: i32,
    pub active_task_action: i32,
    pub current_state_id: i32,
    pub channel_frame_position: f32,
    pub has_exit_clip: i32,
    pub has_boarding_occupant: i32,
    pub is_predicted: i32,
    pub force: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SubmitOutput {
    pub submitted: i32,
    pub action: i32,
    pub animation_state: i32,
    pub exit_to_default: u8,
    pub detach: u8,
    pub blocked_by_entering_gate: u8,
    pub blocked_by_boarder: u8,
    pub blocked_by_priority: u8,
    pub recorded_exit: u8,
    pub unhid_unit: u8,
    pub suppressed_action: u8,
    pub predicted_request: u8,
    pub predicted_detach: u8,
    pub _pad: [u8; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StepInput {
    pub frame: i32,
    pub frame_count: i32,
    pub exit_to_default: u8,
    pub detach: u8,
    pub _pad0: [u8; 2],
    pub detached_weapon_def: i32,
    pub detachment_damage_def: i32,
    pub inventory_weapons: [i32; 4],
    pub inventory_ages: [i32; 4],
    pub inventory_support: [u8; 4],
    pub current_weapon_slot: i32,
    pub desired_weapon_slot: i32,
}

impl Default for StepInput {
    fn default() -> Self {
        Self {
            frame: 0,
            frame_count: 0,
            exit_to_default: 0,
            detach: 0,
            _pad0: [0; 2],
            detached_weapon_def: -1,
            detachment_damage_def: -1,
            inventory_weapons: [-1; 4],
            inventory_ages: [0; 4],
            inventory_support: [0; 4],
            current_weapon_slot: -1,
            desired_weapon_slot: -1,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StepOutput {
    pub playback_ratio: f32,
    pub finished: u8,
    pub exit_seat_called: u8,
    pub exit_reset_velocity: u8,
    pub detached_weapon_spawned: u8,
    pub immediate_equip: u8,
    pub stowed_instead: u8,
    pub detachment_damage_applied: u8,
    pub _pad0: u8,
    pub exit_fast: i32,
    pub exit_immediate_weapon_ready: i32,
    pub motor_program: i32,
    pub detached_weapon_def: i32,
    pub inventory_slot_added: i32,
    pub equipped_slot: i32,
    pub detachment_damage_def: i32,
    pub damage_target_vehicle: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PromptInput {
    pub has_parent_seat: i32,
    pub seat_flags: u32,
    pub grenade_count: i32,
    pub has_grenade_marker: i32,
    pub boarding_grenade_marker: i32,
    pub boarding_grenade_string: i32,
    pub boarding_melee_string: i32,
    pub detach_weapon_string: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PromptOutput {
    pub posted: i32,
    pub string_id: i32,
    pub can_respond: i32,
}

const _: () = assert!(std::mem::size_of::<SubmitInput>() == 48);
const _: () = assert!(std::mem::size_of::<SubmitOutput>() == 24);
const _: () = assert!(std::mem::size_of::<StepInput>() == 64);
const _: () = assert!(std::mem::size_of::<StepOutput>() == 44);
const _: () = assert!(std::mem::size_of::<PromptInput>() == 32);
const _: () = assert!(std::mem::size_of::<PromptOutput>() == 12);

extern "C" {
    pub fn h3_seat_detach_submit(input: *const SubmitInput, out: *mut SubmitOutput);
    pub fn h3_seat_detach_step(input: *const StepInput, out: *mut StepOutput);
    pub fn h3_seat_detach_prompt(input: *const PromptInput, out: *mut PromptOutput);
    pub fn h3_seat_detach_scratch_ptr() -> *mut c_void;
    pub fn h3_seat_detach_submit_scratch();
    pub fn h3_seat_detach_step_scratch();
    pub fn h3_seat_detach_prompt_scratch();
}

pub fn evaluate_submit(input: &SubmitInput) -> SubmitOutput {
    let mut out = SubmitOutput::default();
    unsafe { h3_seat_detach_submit(input, &mut out) };
    out
}

pub fn evaluate_step(input: &StepInput) -> StepOutput {
    let mut out = StepOutput::default();
    unsafe { h3_seat_detach_step(input, &mut out) };
    out
}

pub fn evaluate_prompt(input: &PromptInput) -> PromptOutput {
    let mut out = PromptOutput::default();
    unsafe { h3_seat_detach_prompt(input, &mut out) };
    out
}

pub fn active_action_from_state(state_id: i32) -> i32 {
    match state_id {
        STATE_ENTER | 660..=663 => ACTION_VEHICLE_ENTER,
        STATE_EXIT => ACTION_VEHICLE_EXIT,
        STATE_EXIT_AND_DETACH => ACTION_VEHICLE_EXIT_AND_DETACH,
        STATE_EJECTION => ACTION_VEHICLE_EJECTION,
        STATE_BOARD => ACTION_VEHICLE_BOARD,
        _ => ACTION_NONE,
    }
}

#[no_mangle]
pub extern "C" fn sim_seat_detach_scratch_ptr() -> *mut c_void {
    unsafe { h3_seat_detach_scratch_ptr() }
}

#[no_mangle]
pub extern "C" fn sim_seat_detach_submit_scratch() {
    unsafe { h3_seat_detach_submit_scratch() }
}

#[no_mangle]
pub extern "C" fn sim_seat_detach_step_scratch() {
    unsafe { h3_seat_detach_step_scratch() }
}

#[no_mangle]
pub extern "C" fn sim_seat_detach_prompt_scratch() {
    unsafe { h3_seat_detach_prompt_scratch() }
}
