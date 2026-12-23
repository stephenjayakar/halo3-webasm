//! Halo 3 multiplayer powerup pickup, player trait schedule & expiry, respawn
//! grace traits, active camouflage trait enforcement, and overshield/shield
//! overcharge, decay, recharge, resistance, and stun bindings
//! (`crates/h3-sim/native/powerup_traits.cpp.in`).
//!
//! Reference sources:
//! - `source/game/players.cpp`: `player_pickup_powerup`, `player_update_invisibility`,
//!   `player_handle_death` (powerup clear), spawn shield & grace initialization
//! - `source/game/game_engine_player_traits.cpp`: `game_engine_add_powerup_traits`,
//!   `game_engine_apply_respawn_player_traits`, `game_engine_assemble_player_traits`,
//!   `game_engine_apply_player_traits`, `game_engine_apply_appearance_traits`
//! - `source/game/game_engine_assault.cpp`: `game_get_powerup_traits`
//! - `source/game/game_engine.cpp`: `game_engine_update_player`, `game_engine_player_has_shield`
//! - `source/objects/damage.cpp`: `object_damage_update` (shield overcharge / overshield decay /
//!   recharge / stun), shield resistance scaling, shield stun recharge-rate scaling

use serde_json::Value;

use crate::clock::TICK_HZ;
use crate::data::SandboxData;
use crate::source::Camouflage;
use crate::swat::{
    PowerupFlavor, ResolvedPlayerTraits, SwatAppearanceTraits, SwatMovementTraits,
    SwatPlayerTraits, SwatSensorTraits, SwatShieldVitalityTraits, SwatVariant, SwatWeaponTraits,
};

pub const DAMAGE_FLAG_PASSED_SHIELD_THRESHOLD: u32 = 1 << 1;
pub const DAMAGE_FLAG_BODY_DEPLETED: u32 = 1 << 2;
pub const DAMAGE_FLAG_SHIELD_DEPLETED: u32 = 1 << 3;
pub const DAMAGE_FLAG_SHIELD_DESTROYED: u32 = 1 << 4;
pub const DAMAGE_FLAG_SHIELD_OVER_CHARGING: u32 = 1 << 5;
pub const DAMAGE_FLAG_SHIELD_CHARGING: u32 = 1 << 10;
pub const DAMAGE_FLAG_SHIELD_CHARGING_NETWORKED: u32 = 1 << 11;

pub const PLAYER_FLAG_SUPPRESS_RESPAWN_TRAITS: u32 = 1 << 3;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct PowerupPlayerTraitsC {
    damage_resistance: u8,
    shield_recharge_rate: u8,
    vampirism: u8,
    headshot_immunity: u8,
    shield_multiplier: u8,
    damage_modifier: u8,
    initial_primary_weapon: i8,
    initial_secondary_weapon: i8,
    grenade_count: i16,
    recharging_grenades: u8,
    infinite_ammo: u8,
    weapon_pickup: u8,
    speed: u8,
    gravity: u8,
    vehicle_usage: u8,
    active_camo: u8,
    waypoint: u8,
    aura: u8,
    forced_change_color: u8,
    motion_tracker: u16,
    motion_tracker_range: u16,
}

impl From<&SwatPlayerTraits> for PowerupPlayerTraitsC {
    fn from(t: &SwatPlayerTraits) -> Self {
        Self {
            damage_resistance: t.shield_vitality.damage_resistance,
            shield_recharge_rate: t.shield_vitality.shield_recharge_rate,
            vampirism: t.shield_vitality.vampirism,
            headshot_immunity: t.shield_vitality.headshot_immunity,
            shield_multiplier: t.shield_vitality.shield_multiplier,
            damage_modifier: t.weapons.damage_modifier,
            initial_primary_weapon: t.weapons.initial_primary_weapon,
            initial_secondary_weapon: t.weapons.initial_secondary_weapon,
            grenade_count: t.weapons.grenade_count,
            recharging_grenades: t.weapons.recharging_grenades,
            infinite_ammo: t.weapons.infinite_ammo,
            weapon_pickup: t.weapons.weapon_pickup,
            speed: t.movement.speed,
            gravity: t.movement.gravity,
            vehicle_usage: t.movement.vehicle_usage,
            active_camo: t.appearance.active_camo,
            waypoint: t.appearance.waypoint,
            aura: t.appearance.aura,
            forced_change_color: t.appearance.forced_change_color,
            motion_tracker: t.sensors.motion_tracker,
            motion_tracker_range: t.sensors.motion_tracker_range,
        }
    }
}

impl From<PowerupPlayerTraitsC> for SwatPlayerTraits {
    fn from(c: PowerupPlayerTraitsC) -> Self {
        Self {
            shield_vitality: SwatShieldVitalityTraits {
                damage_resistance: c.damage_resistance,
                shield_recharge_rate: c.shield_recharge_rate,
                vampirism: c.vampirism,
                headshot_immunity: c.headshot_immunity,
                shield_multiplier: c.shield_multiplier,
            },
            weapons: SwatWeaponTraits {
                damage_modifier: c.damage_modifier,
                initial_primary_weapon: c.initial_primary_weapon,
                initial_secondary_weapon: c.initial_secondary_weapon,
                grenade_count: c.grenade_count,
                infinite_ammo: c.infinite_ammo,
                recharging_grenades: c.recharging_grenades,
                weapon_pickup: c.weapon_pickup,
            },
            movement: SwatMovementTraits {
                speed: c.speed,
                gravity: c.gravity,
                vehicle_usage: c.vehicle_usage,
            },
            appearance: SwatAppearanceTraits {
                active_camo: c.active_camo,
                waypoint: c.waypoint,
                aura: c.aura,
                forced_change_color: c.forced_change_color,
            },
            sensors: SwatSensorTraits {
                motion_tracker: c.motion_tracker,
                motion_tracker_range: c.motion_tracker_range,
            },
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct PowerupTraitConfigC {
    base_player_traits: PowerupPlayerTraitsC,
    leader_traits: PowerupPlayerTraitsC,
    red_powerup_traits: PowerupPlayerTraitsC,
    blue_powerup_traits: PowerupPlayerTraitsC,
    yellow_powerup_traits: PowerupPlayerTraitsC,
    respawn_player_traits: PowerupPlayerTraitsC,
    red_powerup_duration_seconds: u8,
    blue_powerup_duration_seconds: u8,
    yellow_powerup_duration_seconds: u8,
    respawn_player_traits_duration_seconds: u8,
    teams_enabled: u8,
    _pad: [u8; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PowerupScheduleState {
    pub powerup_times: [i32; 3],
    pub grace_ticks: i16,
    pub initial_spawn_flag: u8,
    _pad: u8,
    pub player_flags: u32,
    pub invisibility_time: i32,
    pub invisibility_duration: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PowerupUpdateResultC {
    traits: PowerupPlayerTraitsC,
    resolved: ResolvedPlayerTraits,
    active_powerup_flavor: i32,
    powerup_remaining_ticks: u32,
    shield_cleared: u8,
    camo_enabled_event: u8,
    camo_disabled_event: u8,
    _pad: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ShieldUpdateState {
    pub shield_vitality: f32,
    pub maximum_shield_vitality: f32,
    pub shield_stun_ticks: i16,
    _pad: u16,
    pub damage_flags: u32,
}

impl ShieldUpdateState {
    #[inline]
    pub fn new(
        shield_vitality: f32,
        maximum_shield_vitality: f32,
        shield_stun_ticks: i16,
        damage_flags: u32,
    ) -> Self {
        Self {
            shield_vitality,
            maximum_shield_vitality,
            shield_stun_ticks,
            _pad: 0,
            damage_flags,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct BodyUpdateState {
    pub vitality: f32,
    pub maximum: f32,
    pub recharge_rate: f32,
    pub recharge_fraction: f32,
    pub stun: i16,
    pub padding: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ShieldUpdateResult {
    updated: u8,
    recharge_started: u8,
    shield_full: u8,
    shield_restored: u8,
}

impl ShieldUpdateResult {
    #[inline]
    pub fn updated(&self) -> bool {
        self.updated != 0
    }

    #[inline]
    pub fn recharge_started(&self) -> bool {
        self.recharge_started != 0
    }

    #[inline]
    pub fn shield_full(&self) -> bool {
        self.shield_full != 0
    }

    #[inline]
    pub fn shield_restored(&self) -> bool {
        self.shield_restored != 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlayerTraitUpdate {
    pub traits: SwatPlayerTraits,
    pub resolved: ResolvedPlayerTraits,
    pub active_powerup: Option<PowerupFlavor>,
    pub powerup_remaining_ticks: u32,
    pub shield_cleared: bool,
    pub camo_enabled_event: bool,
    pub camo_disabled_event: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpawnTraitInit {
    pub traits: SwatPlayerTraits,
    pub resolved: ResolvedPlayerTraits,
    pub shield_vitality: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PowerupTraitConfig {
    pub base_player_traits: SwatPlayerTraits,
    pub leader_traits: SwatPlayerTraits,
    pub red_powerup_traits: SwatPlayerTraits,
    pub blue_powerup_traits: SwatPlayerTraits,
    pub yellow_powerup_traits: SwatPlayerTraits,
    pub respawn_player_traits: SwatPlayerTraits,
    pub red_powerup_duration_seconds: u8,
    pub blue_powerup_duration_seconds: u8,
    pub yellow_powerup_duration_seconds: u8,
    pub respawn_player_traits_duration_seconds: u8,
    pub teams_enabled: bool,
}

impl From<&PowerupTraitConfig> for PowerupTraitConfigC {
    fn from(c: &PowerupTraitConfig) -> Self {
        Self {
            base_player_traits: PowerupPlayerTraitsC::from(&c.base_player_traits),
            leader_traits: PowerupPlayerTraitsC::from(&c.leader_traits),
            red_powerup_traits: PowerupPlayerTraitsC::from(&c.red_powerup_traits),
            blue_powerup_traits: PowerupPlayerTraitsC::from(&c.blue_powerup_traits),
            yellow_powerup_traits: PowerupPlayerTraitsC::from(&c.yellow_powerup_traits),
            respawn_player_traits: PowerupPlayerTraitsC::from(&c.respawn_player_traits),
            red_powerup_duration_seconds: c.red_powerup_duration_seconds,
            blue_powerup_duration_seconds: c.blue_powerup_duration_seconds,
            yellow_powerup_duration_seconds: c.yellow_powerup_duration_seconds,
            respawn_player_traits_duration_seconds: c.respawn_player_traits_duration_seconds,
            teams_enabled: u8::from(c.teams_enabled),
            _pad: [0; 3],
        }
    }
}

extern "C" {
    fn h3_powerup_pickup(
        schedule: *mut PowerupScheduleState,
        shield_stun_ticks: *mut i16,
        flavor: i32,
        game_time: i32,
        header_flags: u8,
        has_unit: i32,
        is_predicted: i32,
    );

    fn h3_powerup_clear_on_death(schedule: *mut PowerupScheduleState);

    fn h3_powerup_init_on_spawn(
        cfg: *const PowerupTraitConfigC,
        schedule: *mut PowerupScheduleState,
        is_leader: i32,
        is_initial_spawn: i32,
        tick_hz: i32,
        game_time: i32,
        out_traits: *mut PowerupPlayerTraitsC,
        out_resolved: *mut ResolvedPlayerTraits,
        out_shield_vitality: *mut f32,
    );

    fn h3_powerup_update_player(
        cfg: *const PowerupTraitConfigC,
        prev_traits: *const PowerupPlayerTraitsC,
        schedule: *mut PowerupScheduleState,
        shield_vitality: *mut f32,
        camo_state: *mut Camouflage,
        has_unit: i32,
        is_leader: i32,
        run_invisibility_update: i32,
        tick_hz: i32,
        game_time: i32,
        out: *mut PowerupUpdateResultC,
    );

    fn h3_powerup_step_vitality(
        active_traits: *const PowerupPlayerTraitsC,
        shield: *mut ShieldUpdateState,
        base_shield_recharge_rate: f32,
        damage_info_flags: u32,
        tick_hz: i32,
        is_multiplayer: i32,
        has_player: i32,
        is_predicted: i32,
        out: *mut ShieldUpdateResult,
        body: *mut BodyUpdateState,
    );

    fn h3_powerup_shield_damage_resistance(
        victim_traits: *const PowerupPlayerTraitsC,
        ignores_resistance: i32,
    ) -> f32;

    fn h3_powerup_shield_stun_ticks(
        victim_traits: *const PowerupPlayerTraitsC,
        base_stun_time: f32,
        tick_hz: i32,
    ) -> i16;
}

#[inline]
pub fn flavor_to_index(flavor: PowerupFlavor) -> i32 {
    match flavor {
        PowerupFlavor::Red => 0,
        PowerupFlavor::Blue => 1,
        PowerupFlavor::Yellow => 2,
    }
}

#[inline]
pub fn flavor_from_index(index: i32) -> Option<PowerupFlavor> {
    match index {
        0 => Some(PowerupFlavor::Red),
        1 => Some(PowerupFlavor::Blue),
        2 => Some(PowerupFlavor::Yellow),
        _ => None,
    }
}

#[inline]
pub fn flavor_from_equip_id(equip_id: &str) -> Option<PowerupFlavor> {
    match equip_id {
        "powerup_red" => Some(PowerupFlavor::Red),
        "powerup_blue" => Some(PowerupFlavor::Blue),
        "powerup_yellow" => Some(PowerupFlavor::Yellow),
        _ => None,
    }
}

/// Converts a 0-based simulation tick (`sim_tick`) to Halo 3's 1-based
/// `game_time_globals->time` so tick 0 pickups are distinguishable from the
/// `0` ("no powerup") sentinel in `game_engine_add_powerup_traits`.
#[inline]
pub fn sim_tick_to_game_time(sim_tick: u32) -> i32 {
    sim_tick.saturating_add(1).min(i32::MAX as u32) as i32
}

pub fn unchanged_traits() -> SwatPlayerTraits {
    SwatPlayerTraits {
        shield_vitality: SwatShieldVitalityTraits {
            damage_resistance: 0,
            shield_recharge_rate: 0,
            vampirism: 0,
            headshot_immunity: 0,
            shield_multiplier: 0,
        },
        weapons: SwatWeaponTraits {
            damage_modifier: 0,
            initial_primary_weapon: -2,
            initial_secondary_weapon: -2,
            grenade_count: 0,
            infinite_ammo: 0,
            recharging_grenades: 0,
            weapon_pickup: 0,
        },
        movement: SwatMovementTraits {
            speed: 0,
            gravity: 0,
            vehicle_usage: 0,
        },
        appearance: SwatAppearanceTraits {
            active_camo: 0,
            waypoint: 0,
            aura: 0,
            forced_change_color: 0,
        },
        sensors: SwatSensorTraits {
            motion_tracker: 0,
            motion_tracker_range: 0,
        },
    }
}

fn u8_field(obj: &Value, key: &str) -> u8 {
    obj.get(key).and_then(Value::as_u64).unwrap_or(0) as u8
}

fn u16_field(obj: &Value, key: &str) -> u16 {
    obj.get(key).and_then(Value::as_u64).unwrap_or(0) as u16
}

fn i16_field(obj: &Value, key: &str) -> i16 {
    obj.get(key).and_then(Value::as_i64).unwrap_or(0) as i16
}

fn weapon_selection_index(data: &SandboxData, name: Option<&str>) -> i8 {
    match name {
        None | Some("unchanged") => -2,
        Some("none") => -1,
        Some(n) => data
            .swat
            .weapon_selections
            .iter()
            .find(|e| e.name == n)
            .map(|e| e.index as i8)
            .unwrap_or(-2),
    }
}

fn parse_tag_traits(data: &SandboxData, trait_name: Option<&str>) -> SwatPlayerTraits {
    let Some(name) = trait_name else {
        return unchanged_traits();
    };
    if name == "unchanged" || name.is_empty() {
        return unchanged_traits();
    }
    let Some(entry) = data.traits.get(name) else {
        return unchanged_traits();
    };
    let mut out = unchanged_traits();
    if let Some(s) = entry.get("shield traits").and_then(|v| v.get(0)) {
        out.shield_vitality = SwatShieldVitalityTraits {
            damage_resistance: u8_field(s, "damage resistance"),
            shield_recharge_rate: u8_field(s, "shield recharge rate"),
            vampirism: u8_field(s, "vampirism"),
            headshot_immunity: u8_field(s, "headshot immunity"),
            shield_multiplier: u8_field(s, "shield multiplier"),
        };
    }
    if let Some(w) = entry.get("weapon traits").and_then(|v| v.get(0)) {
        out.weapons = SwatWeaponTraits {
            damage_modifier: u8_field(w, "damage modifier"),
            initial_primary_weapon: weapon_selection_index(
                data,
                w.get("initial primary weapon").and_then(Value::as_str),
            ),
            initial_secondary_weapon: weapon_selection_index(
                data,
                w.get("initial secondary weapon").and_then(Value::as_str),
            ),
            grenade_count: i16_field(w, "initial grenade count"),
            infinite_ammo: u8_field(w, "infinite ammo"),
            recharging_grenades: u8_field(w, "recharging grenades"),
            weapon_pickup: u8_field(w, "weapon pickup"),
        };
    }
    if let Some(m) = entry.get("movement traits").and_then(|v| v.get(0)) {
        out.movement = SwatMovementTraits {
            speed: u8_field(m, "speed multiplier"),
            gravity: u8_field(m, "gravity multiplier"),
            vehicle_usage: u8_field(m, "vehicle usage"),
        };
    }
    if let Some(a) = entry.get("appearance traits").and_then(|v| v.get(0)) {
        out.appearance = SwatAppearanceTraits {
            active_camo: u8_field(a, "active camo setting"),
            waypoint: u8_field(a, "waypoint setting"),
            aura: u8_field(a, "aura setting"),
            forced_change_color: u8_field(a, "forced change color setting"),
        };
    }
    if let Some(s) = entry.get("sensor traits").and_then(|v| v.get(0)) {
        out.sensors = SwatSensorTraits {
            motion_tracker: u16_field(s, "motion tracker settings"),
            motion_tracker_range: u16_field(s, "motion tracker range"),
        };
    }
    out
}

impl PowerupTraitConfig {
    pub fn from_swat_variant(variant: &SwatVariant) -> Self {
        Self {
            base_player_traits: variant.map_override.base_player_traits,
            leader_traits: variant.slayer.leader_traits,
            red_powerup_traits: variant.map_override.red_powerup_traits,
            blue_powerup_traits: variant.map_override.blue_powerup_traits,
            yellow_powerup_traits: variant.map_override.yellow_powerup_traits,
            respawn_player_traits: variant.respawn.respawn_player_traits,
            red_powerup_duration_seconds: variant.map_override.red_powerup_duration_seconds,
            blue_powerup_duration_seconds: variant.map_override.blue_powerup_duration_seconds,
            yellow_powerup_duration_seconds: variant.map_override.yellow_powerup_duration_seconds,
            respawn_player_traits_duration_seconds: variant
                .respawn
                .respawn_player_traits_duration_seconds,
            teams_enabled: variant.misc.teams_enabled,
        }
    }

    /// Builds the standard Slayer multiplayer trait schedule directly from
    /// H3EK `multiplayer/multiplayer_globals.multiplayer_globals` (`data.slayer` + `data.traits`).
    pub fn from_sandbox_data(data: &SandboxData, teams_enabled: bool) -> Result<Self, String> {
        let map_override = data
            .slayer
            .get("map override options")
            .and_then(|v| v.get(0))
            .ok_or_else(|| "missing slayer map override options".to_string())?;
        let respawn = data
            .slayer
            .get("respawn options")
            .and_then(|v| v.get(0))
            .ok_or_else(|| "missing slayer respawn options".to_string())?;

        Ok(Self {
            base_player_traits: parse_tag_traits(
                data,
                map_override.get("player traits name").and_then(Value::as_str),
            ),
            leader_traits: parse_tag_traits(
                data,
                data.slayer
                    .get("leader player traits name")
                    .and_then(Value::as_str),
            ),
            red_powerup_traits: parse_tag_traits(
                data,
                map_override
                    .get("red powerup traits name")
                    .and_then(Value::as_str),
            ),
            blue_powerup_traits: parse_tag_traits(
                data,
                map_override
                    .get("blue powerup traits name")
                    .and_then(Value::as_str),
            ),
            yellow_powerup_traits: parse_tag_traits(
                data,
                map_override
                    .get("yellow powerup traits name")
                    .and_then(Value::as_str),
            ),
            respawn_player_traits: parse_tag_traits(
                data,
                respawn
                    .get("respawn player traits name")
                    .and_then(Value::as_str),
            ),
            red_powerup_duration_seconds: u8_field(map_override, "red powerup duration"),
            blue_powerup_duration_seconds: u8_field(map_override, "blue powerup duration"),
            yellow_powerup_duration_seconds: u8_field(map_override, "yellow powerup duration"),
            respawn_player_traits_duration_seconds: u8_field(
                respawn,
                "respawn player traits duration",
            ),
            teams_enabled,
        })
    }

    pub fn for_mode(data: &SandboxData, mode: u32, teams_enabled: bool) -> Result<Self, String> {
        match data.swat.for_mode(mode) {
            Some(variant) => Ok(Self::from_swat_variant(variant)),
            None => Self::from_sandbox_data(data, teams_enabled),
        }
    }

    pub fn init_on_spawn(
        &self,
        schedule: &mut PowerupScheduleState,
        is_leader: bool,
        is_initial_spawn: bool,
        game_time: i32,
    ) -> SpawnTraitInit {
        let cfg = PowerupTraitConfigC::from(self);
        let mut raw_traits = PowerupPlayerTraitsC::default();
        let mut resolved = ResolvedPlayerTraits::default();
        let mut shield_vitality = 0.0f32;
        unsafe {
            h3_powerup_init_on_spawn(
                &cfg,
                schedule,
                i32::from(is_leader),
                i32::from(is_initial_spawn),
                TICK_HZ as i32,
                game_time,
                &mut raw_traits,
                &mut resolved,
                &mut shield_vitality,
            );
        }
        SpawnTraitInit {
            traits: SwatPlayerTraits::from(raw_traits),
            resolved,
            shield_vitality,
        }
    }

    /// Runs Halo 3's per-tick `game_engine_update_player` trait assembly,
    /// no-shield clearing (`!game_engine_player_has_shield`), respawn grace
    /// countdown, and `player_update_invisibility` camo enforcement.
    #[allow(clippy::too_many_arguments)]
    pub fn update_player(
        &self,
        prev_traits: Option<&SwatPlayerTraits>,
        schedule: &mut PowerupScheduleState,
        shield_vitality: Option<&mut f32>,
        camo: Option<&mut Camouflage>,
        is_leader: bool,
        run_invisibility_update: bool,
        game_time: i32,
    ) -> PlayerTraitUpdate {
        let cfg = PowerupTraitConfigC::from(self);
        let prev_raw = prev_traits.map(PowerupPlayerTraitsC::from);
        let prev_ptr = prev_raw
            .as_ref()
            .map_or(std::ptr::null(), std::ptr::from_ref);
        let has_unit = shield_vitality.is_some() || camo.is_some();
        let shield_ptr = shield_vitality.map_or(std::ptr::null_mut(), std::ptr::from_mut);
        let camo_ptr = camo.map_or(std::ptr::null_mut(), std::ptr::from_mut);
        let mut out = PowerupUpdateResultC::default();
        unsafe {
            h3_powerup_update_player(
                &cfg,
                prev_ptr,
                schedule,
                shield_ptr,
                camo_ptr,
                i32::from(has_unit),
                i32::from(is_leader),
                i32::from(run_invisibility_update),
                TICK_HZ as i32,
                game_time,
                &mut out,
            );
        }
        PlayerTraitUpdate {
            traits: SwatPlayerTraits::from(out.traits),
            resolved: out.resolved,
            active_powerup: flavor_from_index(out.active_powerup_flavor),
            powerup_remaining_ticks: out.powerup_remaining_ticks,
            shield_cleared: out.shield_cleared != 0,
            camo_enabled_event: out.camo_enabled_event != 0,
            camo_disabled_event: out.camo_disabled_event != 0,
        }
    }
}

impl PowerupScheduleState {
    /// Runs `source/game/players.cpp::player_pickup_powerup`: records
    /// `powerup_times[flavor] = game_time` and clears `shield_stun_ticks = 0`
    /// for Red powerup (`flavor == PowerupFlavor::Red`).
    pub fn pickup(
        &mut self,
        flavor: PowerupFlavor,
        game_time: i32,
        shield_stun_ticks: Option<&mut i16>,
    ) {
        let has_unit = shield_stun_ticks.is_some();
        let stun_ptr = shield_stun_ticks.map_or(std::ptr::null_mut(), std::ptr::from_mut);
        unsafe {
            h3_powerup_pickup(
                self,
                stun_ptr,
                flavor_to_index(flavor),
                game_time,
                0,
                i32::from(has_unit),
                0,
            );
        }
    }

    /// Runs `source/game/players.cpp::player_handle_death` powerup timestamp clear.
    pub fn clear_on_death(&mut self) {
        unsafe { h3_powerup_clear_on_death(self) };
    }
}

/// Runs `source/objects/damage.cpp::object_damage_update` shield overcharge,
/// multiplayer overshield decay (`overshield / (tick_rate * 90)`), trait-scaled
/// shield recharge (including negative recharge decay), and shield stun decrement.
pub fn step_shield_vitality(
    active_traits: Option<&SwatPlayerTraits>,
    shield: &mut ShieldUpdateState,
    shield_recharge_time: f32,
    damage_info_flags: u32,
) -> ShieldUpdateResult {
    step_vitality_pools(active_traits,shield,shield_recharge_time,damage_info_flags,None)
}

pub fn step_vitality_pools(
    active_traits: Option<&SwatPlayerTraits>,
    shield: &mut ShieldUpdateState,
    shield_recharge_time: f32,
    damage_info_flags: u32,
    body: Option<&mut BodyUpdateState>,
) -> ShieldUpdateResult {
    let raw = active_traits.map(PowerupPlayerTraitsC::from);
    let ptr = raw.as_ref().map_or(std::ptr::null(), std::ptr::from_ref);
    let base_rate = if shield_recharge_time > 0.0 {
        1.0 / shield_recharge_time
    } else {
        0.0
    };
    let mut out = ShieldUpdateResult::default();
    unsafe {
        h3_powerup_step_vitality(
            ptr,
            shield,
            base_rate,
            damage_info_flags,
            TICK_HZ as i32,
            1,
            1,
            0,
            &mut out,
            body.map_or(std::ptr::null_mut(), std::ptr::from_mut),
        );
    }
    out
}

/// Runs `source/objects/damage.cpp` shield damage resistance scaling (`0.0` at
/// `resist >= 1000.0` for Red powerup invulnerability, `1.0 / resist` otherwise).
pub fn shield_damage_resistance_multiplier(
    victim_traits: &SwatPlayerTraits,
    ignores_resistance: bool,
) -> f32 {
    let raw = PowerupPlayerTraitsC::from(victim_traits);
    unsafe { h3_powerup_shield_damage_resistance(&raw, i32::from(ignores_resistance)) }
}

/// Runs `source/objects/damage.cpp` shield stun tick scaling
/// (`round(tick_hz * (base_stun_time / shield_recharge_rate))`).
pub fn shield_stun_ticks_for_traits(
    victim_traits: &SwatPlayerTraits,
    base_stun_time: f32,
) -> u16 {
    let raw = PowerupPlayerTraitsC::from(victim_traits);
    let ticks = unsafe { h3_powerup_shield_stun_ticks(&raw, base_stun_time, TICK_HZ as i32) };
    ticks.max(0) as u16
}
