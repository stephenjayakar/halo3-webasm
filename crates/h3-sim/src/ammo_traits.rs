//! Halo 3 infinite-ammo player trait (`m_infinite_ammo == 2`, active in SWAT)
//! and its original weapon-specific, age/battery, reload, swap/interrupt,
//! pickup/drop, and CHUD HUD rules backed by `crates/h3-sim/native/ammo_traits.cpp.in`.
//!
//! Direct `@source` bindings:
//! - `source/game/game_engine.cpp`: `game_engine_player_grants_infinite_ammo`,
//!   `game_engine_player_has_infinite_ammo`
//! - `source/items/weapons.cpp`: `weapon_is_age_based`, `weapon_get_age`,
//!   `weapon_has_infinite_ammo` (depletion check), `weapon_can_be_fired`,
//!   `weapon_can_be_dual_wielded`, `weapon_age`, `weapon_report_kill`,
//!   `weapon_get_rounds_inventory`, `weapon_take_inventory_rounds`,
//!   `weapon_magazine_update_reload`, `weapon_barrel_check_for_reload`,
//!   `weapon_magazine_start_or_continue_reload`, `weapon_magazine_update`,
//!   `weapon_reloading`, `weapon_interrupt_reload`,
//!   `weapon_interrupt_reload_and_clear_timer`,
//!   `weapon_handle_potential_inventory_item`, `weapon_steal_goodies`,
//!   `weapon_build_weapon_interface_state`, `weapon_trigger_update` (case 2),
//!   `weapon_barrel_fire` (rounds/heat/age)
//! - `source/effects/effects.cpp`: `effects_weapon_age_external`
//! - `source/interface/chud/chud.cpp`: `c_chud_update_user_data::compute_weapon_update`
//! - `source/units/units.cpp`: `unit_can_pickup_weapon`, `unit_inventory_drop_weapon`

use crate::clock::TICK_HZ;
use crate::sandbox::WeaponDef;
use crate::swat::{PowerupFlavor, ResolvedPlayerTraits, SwatPack};
use crate::weapons::WeaponInstance;

pub const INFINITE_AMMO_SETTING_UNCHANGED: u8 = 0;
pub const INFINITE_AMMO_SETTING_DISABLED: u8 = 1;
pub const INFINITE_AMMO_SETTING_ENABLED: u8 = 2;

pub const INFINITE_AMMO_CHUD_SENTINEL: f32 = 3.402823466e38_f32;
pub const INFINITE_RESERVE_RAW: i16 = -1;

pub const CHUD_FLASH_LOADED_LOW: u32 = 1 << 0;
pub const CHUD_FLASH_LOADED_EMPTY: u32 = 1 << 1;
pub const CHUD_FLASH_RESERVE_LOW: u32 = 1 << 2;
pub const CHUD_FLASH_RESERVE_EMPTY: u32 = 1 << 3;
pub const CHUD_FLASH_AGE_LOW: u32 = 1 << 4;
pub const CHUD_FLASH_AGE_EMPTY: u32 = 1 << 5;
pub const CHUD_FLASH_OVERHEATED: u32 = 1 << 6;

pub const DROP_TYPE_DROP: i32 = 0;
pub const DROP_TYPE_DELETE: i32 = 1;
pub const DROP_TYPE_DROP_SECONDARY: i32 = 2;
pub const DROP_TYPE_DROP_DUAL: i32 = 3;

pub const ADDITION_METHOD_NORMAL: i32 = 0;
pub const ADDITION_METHOD_FORCE: i32 = 1;
pub const ADDITION_METHOD_DUAL: i32 = 2;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WeaponAmmoSpec {
    pub weapon_flags: u32,
    pub reload_interrupt_mode: i16,
    pub tracking_type: i16,
    pub definition_id: i32,
    pub has_magazine: i32,
    pub mag_flags: u32,
    pub rounds_recharged: i16,
    pub rounds_total_initial: i16,
    pub rounds_total_maximum: i16,
    pub rounds_loaded_maximum: i16,
    pub rounds_inventory_maximum: i16,
    pub rounds_reload: i16,
    pub barrel_count: i32,
    pub barrel_flags: [u32; 2],
    pub barrel_magazine_index: [i16; 2],
    pub barrel_minimum_rounds: [i16; 2],
    pub barrel_rounds_per_shot: [i16; 2],
    pub barrel_shots_minimum: [i16; 2],
    pub barrel_age_per_round: [f32; 2],
    pub barrel_campaign_age_per_round: [f32; 2],
    pub barrel_heat_per_round: [f32; 2],
    pub trigger_count: i32,
    pub trigger_behavior: i16,
    pub _pad0: i16,
    pub charging_age_degeneration: f32,
    pub external_aging_amount: f32,
    pub campaign_external_aging_amount: f32,
    pub heat_loss_age_scale: f32,
    pub overheated_threshold: f32,
    pub chud_rounds_loaded_warning: i32,
    pub chud_rounds_total_warning: i32,
    pub chud_age_warning: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WeaponAmmoState {
    pub rounds_loaded: i32,
    pub rounds_inventory: i32,
    pub age: f32,
    pub heat: f32,
    pub overheated: u8,
    pub owner_held: u8,
    pub player_owned: u8,
    pub multiplayer: u8,
    pub infinite_ammo_setting: u8,
    pub weapon_pickup_allowed: u8,
    pub game_engine_active: u8,
    pub _pad0: u8,
    pub magazine_state: i16,
    pub magazine_ticks: i16,
    pub magazine_fire_id: i16,
    pub magazine_pending_reload: i16,
    pub trigger_state: i16,
    pub trigger_flags: u8,
    pub _pad1: u8,
    pub barrel_active_shots: [i16; 2],
    pub control_flags: u16,
    pub weapon_state: i16,
    pub time_184: i16,
    pub linked_rounds_inventory: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MagazineStepResult {
    pub updated: i32,
    pub reload_submitted: i32,
    pub reload_finished: i32,
    pub reload_interrupted: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PickupCheckResult {
    pub can_pickup: i32,
    pub primary: [u8; 2],
    pub backpack: [u8; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WeaponHudAmmo {
    pub rounds_loaded: i16,
    pub rounds_loaded_max: i16,
    pub rounds_inventory_raw: i16,
    pub rounds_inventory_max: i16,
    pub rounds_total_chud: f32,
    pub age_chud: f32,
    pub heat: f32,
    pub overheated: f32,
    pub flashing_flags: u32,
    pub infinite_reserve: u8,
    pub infinite_age: u8,
    pub magazine_active: u8,
    pub _pad0: u8,
}

impl WeaponHudAmmo {
    #[inline]
    pub fn has_infinite_reserve(&self) -> bool {
        self.infinite_reserve != 0
    }

    #[inline]
    pub fn has_infinite_age(&self) -> bool {
        self.infinite_age != 0
    }
}

extern "C" {
    fn h3_ammo_player_has_infinite_ammo(st: *const WeaponAmmoState) -> i32;
    fn h3_ammo_is_age_based(spec: *const WeaponAmmoSpec) -> i32;
    fn h3_ammo_update_heat(
        spec: *const WeaponAmmoSpec, st: *mut WeaponAmmoState, dt: f32,
        cooling: f32, hot_cooling: f32, recovery: f32, age_penalty: f32,
    ) -> i32;
    fn h3_ammo_get_age(spec: *const WeaponAmmoSpec, st: *const WeaponAmmoState) -> f32;
    fn h3_ammo_is_depleted(spec: *const WeaponAmmoSpec, st: *const WeaponAmmoState) -> i32;
    fn h3_ammo_can_be_fired(spec: *const WeaponAmmoSpec, st: *const WeaponAmmoState) -> i32;
    fn h3_ammo_apply_age(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        age_delta: f32,
    ) -> i32;
    fn h3_ammo_apply_kill_age(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        victim_default_team: i32,
    ) -> i32;
    fn h3_ammo_apply_external_age(spec: *const WeaponAmmoSpec, st: *mut WeaponAmmoState) -> i32;
    fn h3_ammo_step_charged_hold_age(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        tick_hz: i32,
    ) -> i32;
    fn h3_ammo_fire_barrel(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        barrel_index: i32,
        first_shot: i32,
        force: i32,
        tick_hz: i32,
    ) -> i32;
    fn h3_ammo_barrel_check_for_reload(
        spec: *const WeaponAmmoSpec,
        st: *const WeaponAmmoState,
        barrel_index: i32,
    ) -> i32;
    fn h3_ammo_can_start_or_continue_reload(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        reload_ticks: i16,
        transfer_ticks: i16,
        interrupt_ticks: i16,
    ) -> i32;
    fn h3_ammo_apply_reload_transfer(spec: *const WeaponAmmoSpec, st: *mut WeaponAmmoState);
    fn h3_ammo_step_magazine_update(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        barrel0_firing: i32,
        barrel1_firing: i32,
        tick_hz: i32,
        out: *mut MagazineStepResult,
    ) -> i32;
    fn h3_ammo_interrupt_reload(
        spec: *const WeaponAmmoSpec,
        st: *mut WeaponAmmoState,
        use_grace_window: i32,
        clear_timer: i32,
        tick_hz: i32,
    ) -> i32;
    fn h3_ammo_pickup_ammo(
        spec: *const WeaponAmmoSpec,
        held: *mut WeaponAmmoState,
        ground: *mut WeaponAmmoState,
        ground_is_weapon: i32,
        out_delete_ground: *mut i32,
    ) -> i32;
    fn h3_ammo_steal_goodies(
        spec: *const WeaponAmmoSpec,
        keeper: *mut WeaponAmmoState,
        victim: *mut WeaponAmmoState,
    );
    fn h3_ammo_can_pickup_weapon(
        ground_spec: *const WeaponAmmoSpec,
        ground_st: *const WeaponAmmoState,
        held0_spec: *const WeaponAmmoSpec,
        held0_st: *const WeaponAmmoState,
        held1_spec: *const WeaponAmmoSpec,
        held1_st: *const WeaponAmmoState,
        has_backpack_weapon: i32,
        is_ai: i32,
        multiplayer: i32,
        unit_infinite_ammo_setting: i32,
        weapon_pickup_allowed: i32,
        addition_method: i32,
        out: *mut PickupCheckResult,
    ) -> i32;
    fn h3_ammo_drop_weapon_action(
        spec: *const WeaponAmmoSpec,
        st: *const WeaponAmmoState,
        requested_drop_type: i32,
    ) -> i32;
    fn h3_ammo_build_hud_state(
        spec: *const WeaponAmmoSpec,
        st: *const WeaponAmmoState,
        charge: f32,
        out: *mut WeaponHudAmmo,
    );
}

#[inline]
pub fn setting_from_bool(infinite_ammo: bool) -> u8 {
    if infinite_ammo {
        INFINITE_AMMO_SETTING_ENABLED
    } else {
        INFINITE_AMMO_SETTING_DISABLED
    }
}

#[inline]
pub fn from_resolved_traits(resolved: &ResolvedPlayerTraits) -> bool {
    resolved.infinite_ammo()
}

pub fn unit_has_infinite_ammo(
    mode: u32,
    swat: &SwatPack,
    is_leader: bool,
    powerup: Option<PowerupFlavor>,
    in_respawn_grace: bool,
) -> bool {
    let Some(variant) = swat.for_mode(mode) else {
        return false;
    };
    variant
        .assemble_traits(is_leader, powerup, in_respawn_grace)
        .evaluate()
        .infinite_ammo()
}

impl WeaponAmmoSpec {
    pub fn from_weapon_def(def: &WeaponDef) -> Self {
        let has_magazine = i32::from(!def.magazines.is_empty());
        let (
            mag_flags,
            rounds_total_initial,
            rounds_total_maximum,
            rounds_loaded_maximum,
            rounds_inventory_maximum,
            rounds_reload,
        ) = if let Some(m) = def.magazines.first() {
            let inv_max = (m.rounds_max - m.loaded_max).max(0);
            let flags = u32::from(m.discard_loaded) | (u32::from(m.shell_by_shell) << 1);
            (
                flags,
                m.rounds_initial as i16,
                m.rounds_max as i16,
                m.loaded_max as i16,
                inv_max as i16,
                m.rounds_reloaded as i16,
            )
        } else {
            (0, 0, 0, 0, 0, 0)
        };

        let mut barrel_flags = [0u32; 2];
        let mut barrel_magazine_index = [-1i16; 2];
        let mut barrel_minimum_rounds = [0i16; 2];
        let mut barrel_rounds_per_shot = [0i16; 2];
        let mut barrel_shots_minimum = [1i16; 2];
        let mut barrel_age_per_round = [0.0f32; 2];
        let mut barrel_campaign_age_per_round = [0.0f32; 2];
        let mut barrel_heat_per_round = [0.0f32; 2];

        for (i, b) in def.barrels.iter().take(2).enumerate() {
            barrel_flags[i] = b.flags;
            barrel_magazine_index[i] = if def.magazines.is_empty() { -1 } else { 0 };
            barrel_minimum_rounds[i] = b.rounds_per_shot.max(0) as i16;
            barrel_rounds_per_shot[i] = 0;
            barrel_shots_minimum[i] = i16::from(b.shots_per_fire[0].max(1));
            barrel_age_per_round[i] = b.age_per_round;
            barrel_campaign_age_per_round[i] = b.age_per_round;
            barrel_heat_per_round[i] = b.heat_per_round;
        }

        let (trigger_behavior, charging_age_degeneration) = def
            .triggers
            .first()
            .map_or((0, 0.0), |t| (i16::from(t.behavior), t.charged_drain_rate));

        let external_aging_amount = if def.is_sword {
            0.0
        } else {
            def.melee.energy_per_strike
        };

        let loaded_warn = (i32::from(rounds_loaded_maximum) / 4).max(if rounds_loaded_maximum > 0 { 1 } else { 0 });

        Self {
            weapon_flags: def.flags,
            reload_interrupt_mode: i16::from(def.weapon_type),
            tracking_type: i16::from(def.tracking_type),
            definition_id: def.idx as i32,
            has_magazine,
            mag_flags,
            rounds_recharged: 0,
            rounds_total_initial,
            rounds_total_maximum,
            rounds_loaded_maximum,
            rounds_inventory_maximum,
            rounds_reload,
            barrel_count: def.barrels.len().min(2) as i32,
            barrel_flags,
            barrel_magazine_index,
            barrel_minimum_rounds,
            barrel_rounds_per_shot,
            barrel_shots_minimum,
            barrel_age_per_round,
            barrel_campaign_age_per_round,
            barrel_heat_per_round,
            trigger_count: i32::from(!def.triggers.is_empty()),
            trigger_behavior,
            _pad0: 0,
            charging_age_degeneration,
            external_aging_amount,
            campaign_external_aging_amount: external_aging_amount,
            heat_loss_age_scale: 0.0,
            overheated_threshold: def.overheated_threshold,
            chud_rounds_loaded_warning: loaded_warn,
            chud_rounds_total_warning: i32::from(rounds_loaded_maximum),
            chud_age_warning: 20,
        }
    }
}

impl WeaponAmmoState {
    pub fn from_instance(inst: &WeaponInstance, _def: &WeaponDef, infinite_ammo: bool) -> Self {
        Self {
            rounds_loaded: inst.mag_loaded,
            rounds_inventory: inst.reserve,
            age: inst.age,
            heat: inst.heat,
            overheated: u8::from(inst.overheated),
            owner_held: 1,
            player_owned: 1,
            multiplayer: 1,
            infinite_ammo_setting: setting_from_bool(infinite_ammo),
            weapon_pickup_allowed: 1,
            game_engine_active: 1,
            _pad0: 0,
            magazine_state: i16::from(inst.reload_stage),
            magazine_ticks: inst.reload_ticks as i16,
            magazine_fire_id: -1,
            magazine_pending_reload: 0,
            trigger_state: if inst.charging { 2 } else { 0 },
            trigger_flags: 0,
            _pad1: 0,
            barrel_active_shots: [0, i16::from(inst.laser_beam_ticks)],
            control_flags: 0,
            weapon_state: 0,
            time_184: 0,
            linked_rounds_inventory: -1,
        }
    }

    pub fn from_ground(mag_loaded: i32, reserve: i32, age: f32) -> Self {
        Self {
            rounds_loaded: mag_loaded,
            rounds_inventory: reserve,
            age,
            heat: 0.0,
            overheated: 0,
            owner_held: 0,
            player_owned: 0,
            multiplayer: 1,
            infinite_ammo_setting: INFINITE_AMMO_SETTING_DISABLED,
            weapon_pickup_allowed: 1,
            game_engine_active: 1,
            _pad0: 0,
            magazine_state: 0,
            magazine_ticks: 0,
            magazine_fire_id: -1,
            magazine_pending_reload: 0,
            trigger_state: 0,
            trigger_flags: 0,
            _pad1: 0,
            barrel_active_shots: [0, 0],
            control_flags: 0,
            weapon_state: 0,
            time_184: 0,
            linked_rounds_inventory: -1,
        }
    }

    pub fn write_back(&self, inst: &mut WeaponInstance) {
        inst.mag_loaded = self.rounds_loaded;
        inst.reserve = self.rounds_inventory;
        inst.age = self.age;
        inst.heat = self.heat;
        inst.overheated = self.overheated != 0;
    }
}

pub fn player_has_infinite_ammo(state: &WeaponAmmoState) -> bool {
    unsafe { h3_ammo_player_has_infinite_ammo(state) != 0 }
}

pub fn is_age_based(spec: &WeaponAmmoSpec) -> bool {
    unsafe { h3_ammo_is_age_based(spec) != 0 }
}

pub fn update_heat(
    spec: &WeaponAmmoSpec, state: &mut WeaponAmmoState, dt: f32,
    cooling: f32, hot_cooling: f32, recovery: f32, age_penalty: f32,
) -> bool {
    unsafe { h3_ammo_update_heat(spec, state, dt, cooling, hot_cooling, recovery, age_penalty) != 0 }
}

pub fn effective_age(spec: &WeaponAmmoSpec, state: &WeaponAmmoState) -> f32 {
    unsafe { h3_ammo_get_age(spec, state) }
}

pub fn is_depleted(spec: &WeaponAmmoSpec, state: &WeaponAmmoState) -> bool {
    unsafe { h3_ammo_is_depleted(spec, state) != 0 }
}

pub fn can_be_fired(spec: &WeaponAmmoSpec, state: &WeaponAmmoState) -> bool {
    unsafe { h3_ammo_can_be_fired(spec, state) != 0 }
}

pub fn has_usable_ammo(def: &WeaponDef, inst: &WeaponInstance, infinite_ammo: bool) -> bool {
    let spec = WeaponAmmoSpec::from_weapon_def(def);
    let state = WeaponAmmoState::from_instance(inst, def, infinite_ammo);
    if def.is_melee_only || is_age_based(&spec) {
        !is_depleted(&spec, &state)
    } else if def.magazines.first().is_some_and(|m| m.loaded_max > 0) {
        inst.mag_loaded > 0 && !is_depleted(&spec, &state)
    } else {
        !is_depleted(&spec, &state)
    }
}

pub fn apply_age(spec: &WeaponAmmoSpec, state: &mut WeaponAmmoState, age_delta: f32) -> bool {
    unsafe { h3_ammo_apply_age(spec, state, age_delta) != 0 }
}

pub fn apply_kill_age(
    spec: &WeaponAmmoSpec,
    state: &mut WeaponAmmoState,
    victim_default_team: i32,
) -> bool {
    unsafe { h3_ammo_apply_kill_age(spec, state, victim_default_team) != 0 }
}

pub fn apply_external_age(spec: &WeaponAmmoSpec, state: &mut WeaponAmmoState) -> bool {
    unsafe { h3_ammo_apply_external_age(spec, state) != 0 }
}

pub fn step_charged_hold_age(spec: &WeaponAmmoSpec, state: &mut WeaponAmmoState) -> i32 {
    unsafe { h3_ammo_step_charged_hold_age(spec, state, TICK_HZ as i32) }
}

pub fn fire_barrel(
    spec: &WeaponAmmoSpec,
    state: &mut WeaponAmmoState,
    barrel_index: i32,
    first_shot: bool,
    force: bool,
) -> bool {
    unsafe {
        h3_ammo_fire_barrel(
            spec,
            state,
            barrel_index,
            i32::from(first_shot),
            i32::from(force),
            TICK_HZ as i32,
        ) != 0
    }
}

pub fn barrel_check_for_reload(
    spec: &WeaponAmmoSpec,
    state: &WeaponAmmoState,
    barrel_index: i32,
) -> bool {
    unsafe { h3_ammo_barrel_check_for_reload(spec, state, barrel_index) != 0 }
}

pub fn can_start_or_continue_reload(
    spec: &WeaponAmmoSpec,
    state: &mut WeaponAmmoState,
    reload_ticks: i16,
    transfer_ticks: i16,
    interrupt_ticks: i16,
) -> bool {
    unsafe {
        h3_ammo_can_start_or_continue_reload(
            spec,
            state,
            reload_ticks,
            transfer_ticks,
            interrupt_ticks,
        ) != 0
    }
}

pub fn apply_reload_transfer(spec: &WeaponAmmoSpec, state: &mut WeaponAmmoState) {
    unsafe { h3_ammo_apply_reload_transfer(spec, state) }
}

pub fn step_magazine_update(
    spec: &WeaponAmmoSpec,
    state: &mut WeaponAmmoState,
    barrel0_firing: bool,
    barrel1_firing: bool,
) -> MagazineStepResult {
    let mut out = MagazineStepResult::default();
    unsafe {
        h3_ammo_step_magazine_update(
            spec,
            state,
            i32::from(barrel0_firing),
            i32::from(barrel1_firing),
            TICK_HZ as i32,
            &mut out,
        );
    }
    out
}

pub fn interrupt_reload(
    spec: &WeaponAmmoSpec,
    state: &mut WeaponAmmoState,
    use_grace_window: bool,
    clear_timer: bool,
) -> bool {
    unsafe {
        h3_ammo_interrupt_reload(
            spec,
            state,
            i32::from(use_grace_window),
            i32::from(clear_timer),
            TICK_HZ as i32,
        ) != 0
    }
}

pub fn pickup_ammo(
    spec: &WeaponAmmoSpec,
    held: &mut WeaponAmmoState,
    ground: &mut WeaponAmmoState,
    ground_is_weapon: bool,
) -> (i32, bool) {
    let mut delete_ground = 0i32;
    let picked = unsafe {
        h3_ammo_pickup_ammo(
            spec,
            held,
            ground,
            i32::from(ground_is_weapon),
            &mut delete_ground,
        )
    };
    (picked, delete_ground != 0)
}

pub fn steal_goodies(
    spec: &WeaponAmmoSpec,
    keeper: &mut WeaponAmmoState,
    victim: &mut WeaponAmmoState,
) {
    unsafe { h3_ammo_steal_goodies(spec, keeper, victim) }
}

#[allow(clippy::too_many_arguments)]
pub fn can_pickup_weapon(
    ground_spec: &WeaponAmmoSpec,
    ground_state: &WeaponAmmoState,
    held0: Option<(&WeaponAmmoSpec, &WeaponAmmoState)>,
    held1: Option<(&WeaponAmmoSpec, &WeaponAmmoState)>,
    has_backpack_weapon: bool,
    is_ai: bool,
    multiplayer: bool,
    unit_infinite_ammo: bool,
    weapon_pickup_allowed: bool,
    addition_method: i32,
) -> PickupCheckResult {
    let mut out = PickupCheckResult::default();
    let (h0_spec, h0_st) = held0.map_or((std::ptr::null(), std::ptr::null()), |(s, st)| {
        (s as *const _, st as *const _)
    });
    let (h1_spec, h1_st) = held1.map_or((std::ptr::null(), std::ptr::null()), |(s, st)| {
        (s as *const _, st as *const _)
    });
    unsafe {
        h3_ammo_can_pickup_weapon(
            ground_spec,
            ground_state,
            h0_spec,
            h0_st,
            h1_spec,
            h1_st,
            i32::from(has_backpack_weapon),
            i32::from(is_ai),
            i32::from(multiplayer),
            i32::from(setting_from_bool(unit_infinite_ammo)),
            i32::from(weapon_pickup_allowed),
            addition_method,
            &mut out,
        );
    }
    out
}

pub fn drop_weapon_action(
    spec: &WeaponAmmoSpec,
    state: &WeaponAmmoState,
    requested_drop_type: i32,
) -> i32 {
    unsafe { h3_ammo_drop_weapon_action(spec, state, requested_drop_type) }
}

pub fn build_hud_state(
    spec: &WeaponAmmoSpec,
    state: &WeaponAmmoState,
    charge: f32,
) -> WeaponHudAmmo {
    let mut out = WeaponHudAmmo::default();
    unsafe { h3_ammo_build_hud_state(spec, state, charge, &mut out) };
    out
}
