//! Original Halo 3 weapon pickup, swap, put-away, ready, drop, dual-wield,
//! and motor interruption bridge backed by `crates/h3-sim/native/pickup_swap.cpp.in`.

pub const ACTION_NONE: i32 = -1;
pub const ACTION_DEATH_PING: i32 = 0;
pub const ACTION_CUSTOM_ANIMATION: i32 = 1;
pub const ACTION_HARD_PING: i32 = 6;
pub const ACTION_VEHICLE_EXIT: i32 = 13;
pub const ACTION_VEHICLE_EXIT_AND_DETACH: i32 = 14;
pub const ACTION_VEHICLE_EJECTION: i32 = 15;
pub const ACTION_VEHICLE_BOARD: i32 = 16;
pub const ACTION_VEHICLE_ENTER: i32 = 17;
pub const ACTION_VEHICLE_FLIP: i32 = 21;
pub const ACTION_WEAPON_PICKUP: i32 = 44;
pub const ACTION_PRIMARY_WEAPON_DROP: i32 = 46;
pub const ACTION_SECONDARY_WEAPON_DROP: i32 = 47;
pub const ACTION_STOW: i32 = 50;
pub const ACTION_DRAW: i32 = 51;
pub const ACTION_PRIMARY_WEAPON_SWITCH: i32 = 54;
pub const ACTION_SECONDARY_WEAPON_SWITCH: i32 = 55;
pub const ACTION_GRENADE: i32 = 56;
pub const ACTION_EQUIPMENT: i32 = 57;
pub const ACTION_MELEE_PLAYER: i32 = 60;
pub const ACTION_PRIMARY_WEAPON_PRIMARY_RELOAD: i32 = 61;
pub const ACTION_SECONDARY_WEAPON_PRIMARY_RELOAD: i32 = 63;

pub const RESOURCE_MASK_BASE: i32 = 1;
pub const RESOURCE_MASK_OVERLAY: i32 = 2;
pub const RESOURCE_MASK_PRIMARY_WEAPON: i32 = 4;
pub const RESOURCE_MASK_SECONDARY_WEAPON: i32 = 8;
pub const RESOURCE_MASK_BOTH_WEAPONS: i32 = 12;
pub const RESOURCE_MASK_ALL: i32 = 15;

pub const ADDITION_METHOD_NONE: i32 = -1;
pub const ADDITION_METHOD_NORMAL: i32 = 0;
pub const ADDITION_METHOD_SILENT: i32 = 1;
pub const ADDITION_METHOD_ONE_WEAPON: i32 = 2;
pub const ADDITION_METHOD_TWO_WEAPON: i32 = 3;
pub const ADDITION_METHOD_SWAP_PRIMARY: i32 = 4;
pub const ADDITION_METHOD_DUAL_WIELD: i32 = 5;
pub const ADDITION_METHOD_SWAP_DUAL_WIELD: i32 = 6;
pub const ADDITION_METHOD_SILENT_DUAL_WIELD: i32 = 7;

pub const INTERACTION_WEAPON: i32 = 1;
pub const INTERACTION_MULTIPLAYER_WEAPON: i32 = 9;

pub const DROP_TYPE_DROP: i32 = 0;
pub const DROP_TYPE_DELETE: i32 = 1;
pub const DROP_TYPE_DROP_SECONDARY: i32 = 2;
pub const DROP_TYPE_DROP_DUAL: i32 = 3;

pub const FP_MSG_READY_PRIMARY: i32 = 18;
pub const FP_MSG_READY_SECONDARY: i32 = 19;
pub const FP_MSG_PUT_AWAY_PRIMARY: i32 = 20;
pub const FP_MSG_PUT_AWAY_SECONDARY: i32 = 21;
pub const FP_MSG_READY_OVERHEATED_PRIMARY: i32 = 22;
pub const FP_MSG_READY_OVERHEATED_SECONDARY: i32 = 23;
pub const FP_MSG_PUT_AWAY_END_PRIMARY: i32 = 24;
pub const FP_MSG_PUT_AWAY_END_SECONDARY: i32 = 25;

pub const ANIM_READY_PRIMARY: i32 = 38;
pub const ANIM_PUT_AWAY_PRIMARY: i32 = 39;
pub const ANIM_READY_SECONDARY: i32 = 465;
pub const ANIM_PUT_AWAY_SECONDARY: i32 = 467;

pub const WEAPON_STATE_IDLE: i16 = 0;
pub const WEAPON_STATE_READY: i16 = 9;
pub const WEAPON_STATE_PUT_AWAY: i16 = 10;

pub const MOTOR_TASK_NONE: i32 = -1;
pub const MOTOR_TASK_DEFAULT: i32 = 0;
pub const MOTOR_TASK_WEAPON_ANIMATION: i32 = 27;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PickupWeaponSlot {
    pub valid: i32,
    pub definition_id: i32,
    pub weapon_flags: u32,
    pub ammo_definition_id: i32,
    pub has_magazine: i32,
    pub mag_total_max: i32,
    pub rounds_loaded: i32,
    pub rounds_inventory: i32,
    pub age: f32,
    pub ready_ticks: i16,
    pub turn_on_timer: u8,
    pub ready_for_use_timer: u8,
    pub runtime_flags: u16,
    pub weapon_state: i16,
    pub ready_duration_s: f32,
    pub ready_duration_b_s: f32,
    pub fp_ready_frames: i16,
    pub fp_ready_kf4: i16,
    pub fp_dual_ready_frames: i16,
    pub fp_dual_ready_kf4: i16,
    pub fp_put_away_frames: i16,
    pub fp_put_away_kf4: i16,
    pub fp_dual_put_away_frames: i16,
    pub fp_dual_put_away_kf4: i16,
    pub tp_put_away_frames: i16,
    pub tp_dual_put_away_frames: i16,
    pub tp_ready_frames: i16,
    pub tp_dual_ready_frames: i16,
    pub owner_relation: i32,
    pub parent_unit: i32,
    pub weapon_age_tick: i32,
    pub can_use_in_seat: i32,
    pub mag_inventory_max: i32,
    pub barrel_age: f32,
    pub weapon_type: i16,
    pub active_shots: i16,
    pub barrel_heat: f32,
}

impl Default for PickupWeaponSlot {
    fn default() -> Self {
        Self {
            valid: 0,
            definition_id: -1,
            weapon_flags: 0,
            ammo_definition_id: -1,
            has_magazine: 0,
            mag_total_max: 0,
            rounds_loaded: 0,
            rounds_inventory: 0,
            age: 0.0,
            ready_ticks: 0,
            turn_on_timer: 0,
            ready_for_use_timer: 0,
            runtime_flags: 0,
            weapon_state: WEAPON_STATE_IDLE,
            ready_duration_s: 0.0,
            ready_duration_b_s: 0.0,
            fp_ready_frames: 0,
            fp_ready_kf4: -1,
            fp_dual_ready_frames: 0,
            fp_dual_ready_kf4: -1,
            fp_put_away_frames: 0,
            fp_put_away_kf4: -1,
            fp_dual_put_away_frames: 0,
            fp_dual_put_away_kf4: -1,
            tp_put_away_frames: 0,
            tp_dual_put_away_frames: 0,
            tp_ready_frames: 0,
            tp_dual_ready_frames: 0,
            owner_relation: 0,
            parent_unit: -1,
            weapon_age_tick: 0,
            can_use_in_seat: 1,
            mag_inventory_max: 0,
            barrel_age: 0.0,
            weapon_type: 0,
            active_shots: 0,
            barrel_heat: 0.0,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PickupMotorTask {
    pub valid: i32,
    pub task_type: i32,
    pub action: i32,
    pub resources: i16,
    pub interrupted: u8,
    pub _pad0: u8,
    pub anim_id: i32,
    pub frame: i16,
    pub frame_count: i16,
    pub past_event_flags: u16,
    pub _pad1: u16,
}

impl Default for PickupMotorTask {
    fn default() -> Self {
        Self {
            valid: 0,
            task_type: MOTOR_TASK_NONE,
            action: ACTION_NONE,
            resources: 0,
            interrupted: 0,
            _pad0: 0,
            anim_id: -1,
            frame: 0,
            frame_count: 0,
            past_event_flags: 0,
            _pad1: 0,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PickupSwapState {
    pub game_time: i32,
    pub is_multiplayer: i32,
    pub is_predicted: i32,
    pub infinite_ammo: i32,
    pub weapon_pickup_allowed: i32,
    pub in_vehicle: i32,
    pub unit_accel_prevents_action: i32,
    pub switch_weapon_held: i32,
    pub switch_weapon_consumed: i32,
    pub player_flags: u32,
    pub current_weapon: [i8; 2],
    pub desired_weapon: [i8; 2],
    pub slots: [PickupWeaponSlot; 5],
    pub tasks: [PickupMotorTask; 4],
}

impl Default for PickupSwapState {
    fn default() -> Self {
        Self {
            game_time: 0,
            is_multiplayer: 1,
            is_predicted: 0,
            infinite_ammo: 0,
            weapon_pickup_allowed: 1,
            in_vehicle: 0,
            unit_accel_prevents_action: 0,
            switch_weapon_held: 0,
            switch_weapon_consumed: 0,
            player_flags: 0,
            current_weapon: [-1, -1],
            desired_weapon: [-1, -1],
            slots: [PickupWeaponSlot::default(); 5],
            tasks: [PickupMotorTask::default(); 4],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PickupSwapResult {
    pub succeeded: i32,
    pub pickup_method: i32,
    pub pickup_resource_mask: i32,
    pub blocked_by_motor: i32,
    pub suppressed_action_mask: i32,
    pub unzoomed: i32,
    pub chud_picked_up: i32,
    pub dropped_count: i32,
    pub dropped_def_ids: [i32; 3],
    pub dropped_drop_types: [i32; 3],
    pub dropped_thrown: [i32; 3],
    pub dropped_rounds_loaded: [i32; 3],
    pub dropped_rounds_inventory: [i32; 3],
    pub dropped_age: [f32; 3],
    pub stole_goodies: i32,
    pub fp_message_count: i32,
    pub fp_messages: [i32; 8],
    pub fp_message_hands: [i32; 8],
    pub interrupted_actions_mask: i32,
    pub switch_finished_count: i32,
    pub tp_anim_submitted_hand: [i32; 2],
    pub tp_anim_action_hand: [i32; 2],
    pub slot_sources: [i32; 4],
    pub dropped_sources: [i32; 3],
}

impl Default for PickupSwapResult {
    fn default() -> Self {
        Self {
            succeeded: 0,
            pickup_method: ADDITION_METHOD_NONE,
            pickup_resource_mask: 0,
            blocked_by_motor: 0,
            suppressed_action_mask: 0,
            unzoomed: 0,
            chud_picked_up: 0,
            dropped_count: 0,
            dropped_def_ids: [-1; 3],
            dropped_drop_types: [0; 3],
            dropped_thrown: [0; 3],
            dropped_rounds_loaded: [0; 3],
            dropped_rounds_inventory: [0; 3],
            dropped_age: [0.0; 3],
            stole_goodies: 0,
            fp_message_count: 0,
            fp_messages: [0; 8],
            fp_message_hands: [0; 8],
            interrupted_actions_mask: 0,
            switch_finished_count: 0,
            tp_anim_submitted_hand: [-1; 2],
            tp_anim_action_hand: [-1; 2],
            slot_sources: [-1; 4],
            dropped_sources: [-1; 3],
        }
    }
}

const _: () = assert!(core::mem::size_of::<PickupWeaponSlot>() == 108);
const _: () = assert!(core::mem::size_of::<PickupMotorTask>() == 28);
const _: () = assert!(core::mem::size_of::<PickupSwapState>() == 696);
const _: () = assert!(core::mem::size_of::<PickupSwapResult>() == 228);

/// A source index of 0..=3 names an inventory object, 4 the device,
/// and 5..=8 a grenade palette entry. Slots come back in unit_died order.
#[derive(Clone, Copy, Default, Debug)]
#[repr(C)]
pub struct DeathDrop {
    pub source: i32,
    pub drop_type: i32,
    pub loaded: i32,
    pub reserve: i32,
    pub age: f32,
}

const _: () = assert!(core::mem::size_of::<DeathDrop>() == 20);

pub fn death_drops(
    state: &PickupSwapState,
    equipment_charges: i32,
    grenades: [i32; 4],
) -> Vec<DeathDrop> {
    let grenades = grenades.map(|n| n.clamp(0, i8::MAX as i32));
    let capacity = 5 + grenades.iter().sum::<i32>();
    let mut drops = vec![DeathDrop::default(); capacity as usize];
    let count = unsafe {
        h3_pickup_unit_died(
            state,
            equipment_charges,
            grenades.as_ptr(),
            drops.as_mut_ptr(),
            capacity,
        )
    };
    drops.truncate(count as usize);
    drops
}

pub fn loose_ticks(rate: i32) -> u32 {
    unsafe { h3_pickup_loose_ticks(rate) as u32 }
}

extern "C" {
    fn h3_pickup_loose_ticks(rate: i32) -> i32;
    fn h3_pickup_unit_died(
        state: *const PickupSwapState,
        equipment_charges: i32,
        grenades: *const i32,
        items: *mut DeathDrop,
        capacity: i32,
    ) -> i32;
    fn h3_weapon_trigger_disabled(ticks: u16, inhibited: i32, overheated: i32) -> i32;
    fn h3_pickup_cycle(state: *mut PickupSwapState, out: *mut PickupSwapResult) -> i32;
    fn h3_pickup_prepare(flags: *mut u32, held: u32, suppress: i32) -> u32;
    fn h3_pickup_try_swap(
        state: *mut PickupSwapState,
        primary: i32,
        interaction_type: i32,
        ground_slot: i32,
        out: *mut PickupSwapResult,
    ) -> i32;
    fn h3_pickup_switch_weapon(
        state: *mut PickupSwapState,
        hand: i32,
        desired_slot: i32,
        immediate: i32,
        force: i32,
        out: *mut PickupSwapResult,
    ) -> i32;
    fn h3_pickup_reset_objective(state: *mut PickupSwapState, out: *mut PickupSwapResult);
    fn h3_pickup_drop_weapon(
        state: *mut PickupSwapState,
        primary: i32,
        immediate: i32,
        out: *mut PickupSwapResult,
    ) -> i32;
    fn h3_pickup_step_tick(state: *mut PickupSwapState, out: *mut PickupSwapResult) -> i32;
    fn h3_pickup_motor_allow(state: *const PickupSwapState, action: i32, resource_mask: i32)
        -> i32;
    fn h3_pickup_motor_interrupt(
        state: *mut PickupSwapState,
        resource_mask: i32,
        allowed_resources: i32,
        out: *mut PickupSwapResult,
    ) -> i32;
    fn h3_pickup_ready_ticks_mode1(frame_count: i16, kf4: i16) -> i16;
}

#[inline]
pub fn cycle(state: &mut PickupSwapState) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_cycle(state, &mut out);
    }
    out
}

pub fn trigger_disabled(ticks: u16, inhibited: bool, overheated: bool) -> bool {
    unsafe { h3_weapon_trigger_disabled(ticks, i32::from(inhibited), i32::from(overheated)) != 0 }
}

pub fn prepare(flags: &mut u32, held: u32, suppress: Option<i32>) -> u32 {
    unsafe { h3_pickup_prepare(flags, held, suppress.unwrap_or(-1)) }
}

pub fn try_swap_weapon(
    state: &mut PickupSwapState,
    primary: bool,
    interaction_type: i32,
    ground_slot: i32,
) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_try_swap(
            state,
            i32::from(primary),
            interaction_type,
            ground_slot,
            &mut out,
        );
    }
    out
}

#[inline]
pub fn switch_weapon(
    state: &mut PickupSwapState,
    hand: i32,
    desired_slot: i32,
    immediate: bool,
    force: bool,
) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_switch_weapon(
            state,
            hand,
            desired_slot,
            i32::from(immediate),
            i32::from(force),
            &mut out,
        );
    }
    out
}

#[inline]
pub fn reset_objective(state:&mut PickupSwapState)->PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe { h3_pickup_reset_objective(state,&mut out); }
    out
}

pub fn drop_weapon(
    state: &mut PickupSwapState,
    primary: bool,
    immediate: bool,
) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_drop_weapon(state, i32::from(primary), i32::from(immediate), &mut out);
    }
    out
}

#[inline]
pub fn step_tick(state: &mut PickupSwapState) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_step_tick(state, &mut out);
    }
    out
}

#[inline]
pub fn motor_task_allow(state: &PickupSwapState, action: i32, resource_mask: i32) -> bool {
    unsafe { h3_pickup_motor_allow(state, action, resource_mask) != 0 }
}

#[inline]
pub fn motor_task_interrupt(
    state: &mut PickupSwapState,
    resource_mask: i32,
    allowed_resources: i32,
) -> PickupSwapResult {
    let mut out = PickupSwapResult::default();
    unsafe {
        h3_pickup_motor_interrupt(state, resource_mask, allowed_resources, &mut out);
    }
    out
}

#[inline]
pub fn ready_ticks_mode1(frame_count: i16, kf4: i16) -> u16 {
    unsafe { h3_pickup_ready_ticks_mode1(frame_count, kf4) }.max(0) as u16
}
