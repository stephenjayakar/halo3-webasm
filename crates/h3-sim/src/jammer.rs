//! Halo 3 Radar Jammer and CHUD motion-sensor runtime compiled directly from
//! the supplied decompilation (`crates/h3-sim/native/jammer.cpp.in`).
//!
//! Reference routines compiled verbatim via `@source`:
//! - `source/math/random_math.h`: `random_seed_next`
//! - `source/math/periodic_functions.cpp`: `k_periodic_function_tables`,
//!   `periodic_function_evaluate`
//! - `source/items/equipment.cpp`: `equipment_find_slot`,
//!   `equipment_compute_orbit_point`, `equipment_update` (cases 3 & 4)
//! - `source/game/game.cpp`: tick-start `equipment_slots` active sweep
//! - `source/game/game_engine.cpp`: `game_engine_update_waypoint_timers`
//! - `source/game/game_engine_default.cpp`: `c_game_engine::team_is_enemy`
//! - `source/game/game_engine_player_traits.cpp`:
//!   `c_player_trait_sensors::get_motion_tracker_range`
//! - `source/interface/chud/chud.cpp`: `chud_find_slot_containing_point`,
//!   `chud_persistent_user_data_initialize`
//! - `source/interface/chud/chud_motion_sensor.h/.cpp`:
//!   `c_chud_motion_sensor` (`update_user_properties`, `update_tracked_entities`,
//!   `object_should_be_tracked`, `update_tracked_entity`, `new_tracked_entity`,
//!   `object_get_blip_type`, `object_get_blip_size`, `object_is_moving`,
//!   `object_velocity_exceeds_threshold`, `build_new_history`,
//!   `entity_create_blip`, `create_custom_blip`, `enemies_nearby`,
//!   `chud_motion_sensor_equipment_is_active_noise_maker`)
//! - `source/interface/chud/chud_draw.cpp`:
//!   `history_build_geometry`, `blip_build_geometry`, `draw` 10-layer ring loop.

use std::ffi::c_void;

use crate::math::Vec3;

/// `object_identifier::type` values used by `c_chud_motion_sensor`.
pub const OBJECT_TYPE_BIPED: i32 = 0;
pub const OBJECT_TYPE_VEHICLE: i32 = 1;
pub const OBJECT_TYPE_EQUIPMENT: i32 = 3;
pub const OBJECT_TYPE_CREATURE: i32 = 11;
pub const OBJECT_TYPE_GIANT: i32 = 12;

/// `object_datum::flags` bit 0 (`object_should_be_tracked` rejects hidden objects).
pub const OBJECT_FLAG_HIDDEN: u32 = 1 << 0;
/// `object_datum::damage_flags` bit 2 (`_object_damage_body_depleted_bit`).
pub const DAMAGE_FLAG_BODY_DEPLETED: u32 = 1 << 2;
/// `object_datum::physics_flags` bit 9 (at rest -> velocity treated as 0).
pub const PHYSICS_FLAG_AT_REST: u32 = 1 << 9;
/// `unit_datum::unit.unit_flags` bit 22 (crouching -> horizontal velocity halved).
pub const UNIT_FLAG_CROUCHING: u32 = 1 << 22;

/// `c_chud_motion_sensor::e_blip_type` / `s_motion_sensor_blip::intensity`.
pub const BLIP_NONE: u8 = 0;
pub const BLIP_SELF: u8 = 1;
pub const BLIP_FRIENDLY: u8 = 2;
pub const BLIP_ENEMY: u8 = 3;
pub const BLIP_EMPTY: u8 = 4;
pub const BLIP_CUSTOM_ONSCREEN: u8 = 5;
pub const BLIP_CUSTOM_OFFSCREEN: u8 = 6;
pub const BLIP_PING: u8 = 7;

/// `unit_definition::motion_sensor_blip_size` (`globals.chud_globals_definition`).
pub const BLIP_SIZE_MEDIUM: i16 = 0;
pub const BLIP_SIZE_SMALL: i16 = 1;
pub const BLIP_SIZE_LARGE: i16 = 2;

/// Weapon-fire `dual_error_ticks` duration (`motor/action_system.cpp:264`: `0.3s` at 30 Hz).
pub const DUAL_ERROR_FIRE_TICKS: u8 = 9;

/// Maximum simultaneous equipment orbit slots (`chud_scripting_globals_tls::equipment_slots[8]`).
pub const MAX_EQUIPMENT_SLOTS: usize = 8;

/// Maximum quads emitted across 10 history layers × 16 blips per layer.
pub const MAX_DRAW_QUADS: usize = 160;

/// `e_motion_tracker_setting` (`source/game/player_traits.h:145`).
#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionTrackerMode {
    Default = 0,
    Off = 1,
    AlliesOnly = 2,
    Normal = 3,
    Enhanced = 4,
}

/// `e_motion_tracker_range_setting` (`source/game/player_traits.h:150`).
#[repr(i32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MotionTrackerRange {
    Unchanged = 0,
    M10 = 1,
    M15 = 2,
    M25 = 3,
    M50 = 4,
    M75 = 5,
    M100 = 6,
    M150 = 7,
}

/// Tag-derived Radar Jammer deployed parameters (`objects/equipment/jammer/jammer.equipment`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct JammerTagConfig {
    pub arm_time: f32,
    pub noise_radius: f32,
    pub noise_count: i32,
    pub flash_radius: f32,
    pub self_destruct_time: f32,
}

impl Default for JammerTagConfig {
    fn default() -> Self {
        Self {
            arm_time: 1.0,
            noise_radius: 20.0,
            noise_count: 20,
            flash_radius: 10.0,
            self_destruct_time: 20.0,
        }
    }
}

/// Tag-derived `ui/chud/globals.chud_globals_definition` motion-sensor draw parameters.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct MotionSensorChudConfig {
    /// `[medium, small, large, max_age_size, size_power, alpha_power]`.
    pub blip_radius: [f32; 6],
    /// Virtual HUD sensor center `[x, y]` (`[55.0, 661.0]` at 1280×720).
    pub origin: [f32; 2],
    /// Virtual HUD sensor display radius (`58.0`).
    #[serde(rename = "sensor_radius")]
    pub blip_scale: f32,
    /// Virtual HUD base blip radius (`4.0`).
    pub blip_forward_scale: f32,
}

impl Default for MotionSensorChudConfig {
    fn default() -> Self {
        Self {
            blip_radius: [1.0, 0.6, 1.8, 2.0, 1.0, 2.0],
            origin: [55.0, 661.0],
            blip_scale: 58.0,
            blip_forward_scale: 4.0,
        }
    }
}

/// C-ABI snapshot of a unit, vehicle, creature, or equipment object for one sensor tick.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SensorEntity {
    pub object_index: i32,
    pub object_type: i32,
    pub team: i32,
    pub player_index: i32,
    pub actor_index: i32,
    pub driver_object_index: i32,
    pub gunner_object_index: i32,
    pub grace_ticks: i32,
    pub origin: [f32; 3],
    pub bounding_center: [f32; 3],
    pub head_position: [f32; 3],
    pub velocity: [f32; 3],
    pub object_flags: u32,
    pub damage_flags: u32,
    pub physics_flags: u32,
    pub unit_flags: u32,
    pub dual_error_ticks: [u8; 2],
    pub action_active: i8,
    pub has_orbit: u8,
    pub blip_size: i16,
    pub has_proximity_mine: u8,
    pub _pad0: u8,
    pub activation_time: i32,
    pub orbit_arm_time: f32,
    pub orbit_radius: f32,
    pub orbit_count: i32,
    pub orbit_flash_radius: f32,
    pub self_destruct_time: f32,
}

impl Default for SensorEntity {
    fn default() -> Self {
        Self {
            object_index: -1,
            object_type: OBJECT_TYPE_BIPED,
            team: -1,
            player_index: -1,
            actor_index: -1,
            driver_object_index: -1,
            gunner_object_index: -1,
            grace_ticks: 0,
            origin: [0.0; 3],
            bounding_center: [0.0; 3],
            head_position: [0.0; 3],
            velocity: [0.0; 3],
            object_flags: 0,
            damage_flags: 0,
            physics_flags: 0,
            unit_flags: 0,
            dual_error_ticks: [0; 2],
            action_active: 0,
            has_orbit: 0,
            blip_size: BLIP_SIZE_MEDIUM,
            has_proximity_mine: 0,
            _pad0: 0,
            activation_time: -1,
            orbit_arm_time: 0.0,
            orbit_radius: 0.0,
            orbit_count: 0,
            orbit_flash_radius: 0.0,
            self_destruct_time: 0.0,
        }
    }
}

impl SensorEntity {
    /// Construct a player biped snapshot.
    #[allow(clippy::too_many_arguments)]
    pub fn player_biped(
        object_index: i32,
        player_index: i32,
        team: i32,
        feet: Vec3,
        head: Vec3,
        vel: Vec3,
        crouched: bool,
        alive: bool,
        dual_error_ticks: [u8; 2],
        action_active: i8,
        grace_ticks: i32,
    ) -> Self {
        let mut e = Self {
            object_index,
            object_type: OBJECT_TYPE_BIPED,
            team,
            player_index,
            grace_ticks,
            origin: [feet.x, feet.y, feet.z],
            bounding_center: [feet.x, feet.y, (feet.z + head.z) * 0.5],
            head_position: [head.x, head.y, head.z],
            velocity: [vel.x, vel.y, vel.z],
            dual_error_ticks,
            action_active,
            blip_size: BLIP_SIZE_MEDIUM,
            ..Self::default()
        };
        if crouched {
            e.unit_flags |= UNIT_FLAG_CROUCHING;
        }
        if !alive {
            e.damage_flags |= DAMAGE_FLAG_BODY_DEPLETED;
        }
        e
    }

    /// Construct a vehicle snapshot.
    #[allow(clippy::too_many_arguments)]
    pub fn vehicle(
        object_index: i32,
        team: i32,
        center: Vec3,
        vel: Vec3,
        driver_object_index: i32,
        gunner_object_index: i32,
        alive: bool,
        blip_size: i16,
    ) -> Self {
        let mut e = Self {
            object_index,
            object_type: OBJECT_TYPE_VEHICLE,
            team,
            driver_object_index,
            gunner_object_index,
            origin: [center.x, center.y, center.z],
            bounding_center: [center.x, center.y, center.z],
            head_position: [center.x, center.y, center.z],
            velocity: [vel.x, vel.y, vel.z],
            blip_size,
            ..Self::default()
        };
        if !alive {
            e.damage_flags |= DAMAGE_FLAG_BODY_DEPLETED;
        }
        e
    }

    /// Construct a deployed Radar Jammer equipment snapshot.
    pub fn jammer(
        object_index: i32,
        center: Vec3,
        activation_time: i32,
        alive: bool,
        cfg: JammerTagConfig,
    ) -> Self {
        let mut e = Self {
            object_index,
            object_type: OBJECT_TYPE_EQUIPMENT,
            origin: [center.x, center.y, center.z],
            bounding_center: [center.x, center.y, center.z],
            head_position: [center.x, center.y, center.z],
            has_orbit: 1,
            has_proximity_mine: 1,
            activation_time,
            orbit_arm_time: cfg.arm_time,
            orbit_radius: cfg.noise_radius,
            orbit_count: cfg.noise_count,
            orbit_flash_radius: cfg.flash_radius,
            self_destruct_time: cfg.self_destruct_time,
            ..Self::default()
        };
        if !alive {
            e.damage_flags |= DAMAGE_FLAG_BODY_DEPLETED;
        }
        e
    }
}

/// Viewer properties for `c_chud_motion_sensor::update`.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SensorViewer {
    pub unit_object_index: i32,
    pub team: i32,
    pub look_yaw: f32,
    pub motion_tracker_mode: i32,
    pub motion_tracker_range_enum: i32,
    pub multiplayer: u8,
    pub has_teams: u8,
    /// FFA engines may assign allies independently of score teams.
    pub friendly_players: u16,
    pub sneak_forward: f32,
}

impl SensorViewer {
    pub fn multiplayer_default(
        unit_object_index: i32,
        team: i32,
        look_yaw: f32,
        has_teams: bool,
        sneak_forward: f32,
    ) -> Self {
        Self {
            unit_object_index,
            team,
            look_yaw,
            motion_tracker_mode: MotionTrackerMode::Normal as i32,
            motion_tracker_range_enum: MotionTrackerRange::M25 as i32,
            multiplayer: 1,
            has_teams: u8::from(has_teams),
            friendly_players: 0,
            sneak_forward,
        }
    }
}

/// Read-only view of one `s_equipment_slot` in `g_chud_scripting_globals->equipment_slots[8]`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct EquipmentSlotView {
    pub in_use: u8,
    pub active: u8,
    pub _pad: [u8; 2],
    pub start_time: i32,
    pub identifier: i32,
    pub center: [f32; 3],
    pub radius: f32,
    pub speed: f32,
    pub point_count: i32,
}

/// One rendered blip quad produced by `c_chud_motion_sensor::draw()` ->
/// `history_build_geometry()` -> `blip_build_geometry()`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct SensorDrawQuad {
    /// Normalized sensor X offset (`+1.0` = right edge of sensor disc).
    pub x: f32,
    /// Normalized sensor Y offset (`-1.0` = top/forward edge of sensor disc).
    pub y: f32,
    /// Half-width/height in 1280×720 virtual HUD pixels.
    pub radius: f32,
    /// Alpha byte `[0..=255]`.
    pub alpha: u8,
    /// `e_blip_type` (`1=self, 2=friendly, 3=enemy, 4=empty, 5/6=custom, 7=ping`).
    pub intensity: u8,
    /// `e_blip_size` (`0=medium, 1=small, 2=large`).
    pub size: u8,
    /// `sensor_blips` sequence index (`0=dot, 1=custom_in, 2=custom_out, 3=ping_ring`).
    pub shape: u8,
    /// History layer `0` (oldest, `fraction = 0.1`) .. `9` (newest, `fraction = 1.0`).
    pub history_layer: u8,
    #[serde(skip)]
    pub _pad: [u8; 3],
}

extern "C" {
    fn h3_jammer_state_size() -> usize;
    fn h3_jammer_init(st: *mut c_void, cfg: *const MotionSensorChudConfig);
    fn h3_jammer_reset_sensor(st: *mut c_void);
    fn h3_jammer_begin_tick(st: *mut c_void, tick: i32);
    fn h3_jammer_update_equipment(
        st: *mut c_void,
        tick: i32,
        equipment_index: i32,
        center_xyz: *const f32,
        activation_time: i32,
        body_depleted: bool,
        has_proximity_mine: bool,
        self_destruct_time: f32,
        has_orbit: bool,
        orbit_arm_time: f32,
        orbit_radius: f32,
        orbit_count: i32,
        orbit_flash_radius: f32,
    ) -> bool;
    fn h3_jammer_end_tick_slots(st: *mut c_void);
    fn h3_jammer_update_sensor(
        st: *mut c_void,
        tick: i32,
        viewer: *const SensorViewer,
        entities: *const SensorEntity,
        entity_count: i32,
    );
    fn h3_jammer_build_draw_quads(
        st: *mut c_void,
        out_quads: *mut SensorDrawQuad,
        max_quads: i32,
    ) -> i32;
    fn h3_jammer_slot_info(st: *const c_void, index: i32, out: *mut EquipmentSlotView);
    fn h3_jammer_containing_slot(
        st: *mut c_void,
        point_xyz: *const f32,
        use_alternate_radius: bool,
    ) -> i32;
    fn h3_jammer_compute_orbit_point(
        st: *mut c_void,
        tick: i32,
        slot_index: i32,
        sub_index: i32,
        out_xyz: *mut f32,
    );
    fn h3_jammer_enemies_nearby(
        st: *mut c_void,
        tick: i32,
        viewer: *const SensorViewer,
        entities: *const SensorEntity,
        entity_count: i32,
    ) -> bool;
    fn h3_jammer_object_velocity_exceeds_threshold(
        st: *mut c_void,
        entity: *const SensorEntity,
        sneak_forward: f32,
    ) -> bool;
    fn h3_jammer_is_active_noise_maker(
        st: *mut c_void,
        tick: i32,
        entity: *const SensorEntity,
    ) -> bool;
    fn h3_jammer_periodic_eval(function: i16, time: f32) -> f32;
}

/// Owned, isolated Halo 3 Radar Jammer + Motion Sensor simulation state.
pub struct MotionSensorSystem {
    // 8-byte aligned heap buffer sized dynamically to `sizeof(h3_jammer_state)`.
    buf: Box<[u64]>,
    chud: MotionSensorChudConfig,
}

impl MotionSensorSystem {
    pub fn new(chud: MotionSensorChudConfig) -> Self {
        let bytes = unsafe { h3_jammer_state_size() };
        let words = bytes.div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; words].into_boxed_slice();
        unsafe {
            h3_jammer_init(buf.as_mut_ptr().cast::<c_void>(), &chud);
        }
        Self { buf, chud }
    }

    pub fn chud_config(&self) -> MotionSensorChudConfig {
        self.chud
    }

    fn ptr(&self) -> *const c_void {
        self.buf.as_ptr().cast::<c_void>()
    }

    fn ptr_mut(&mut self) -> *mut c_void {
        self.buf.as_mut_ptr().cast::<c_void>()
    }

    /// `chud_motion_sensor_invalidate` / `c_chud_motion_sensor::reset`.
    /// Call on local player respawn / map reset.
    pub fn reset_sensor(&mut self) {
        unsafe { h3_jammer_reset_sensor(self.ptr_mut()) }
    }

    /// Start of game tick (`source/game/game.cpp:2144`): marks all 8 slots `active = false`.
    pub fn begin_tick(&mut self, tick: i32) {
        unsafe { h3_jammer_begin_tick(self.ptr_mut(), tick) }
    }

    /// `equipment_update` cases 3 & 4 for one deployed Radar Jammer.
    ///
    /// Returns `true` if case 3's `self_destruct_time` (`age > 20.0s`) depleted the
    /// equipment body on this tick.
    #[allow(clippy::too_many_arguments)]
    pub fn update_jammer_equipment(
        &mut self,
        tick: i32,
        equipment_index: i32,
        center: Vec3,
        activation_time: i32,
        body_depleted: bool,
        cfg: JammerTagConfig,
    ) -> bool {
        let c = [center.x, center.y, center.z];
        unsafe {
            h3_jammer_update_equipment(
                self.ptr_mut(),
                tick,
                equipment_index,
                c.as_ptr(),
                activation_time,
                body_depleted,
                cfg.self_destruct_time > 0.0,
                cfg.self_destruct_time,
                true,
                cfg.arm_time,
                cfg.noise_radius,
                cfg.noise_count,
                cfg.flash_radius,
            )
        }
    }

    /// Post-tick slot expiration (`source/game/game_engine.cpp:2013`): clears `in_use = false`
    /// for any slot whose `active` stayed `false` during this tick.
    pub fn end_tick_slots(&mut self) {
        unsafe { h3_jammer_end_tick_slots(self.ptr_mut()) }
    }

    /// `c_chud_motion_sensor::update(true, &navpoints)` for the current tick.
    pub fn update_sensor(&mut self, tick: i32, viewer: &SensorViewer, entities: &[SensorEntity]) {
        unsafe {
            h3_jammer_update_sensor(
                self.ptr_mut(),
                tick,
                viewer,
                entities.as_ptr(),
                entities.len() as i32,
            );
        }
    }

    /// `c_chud_motion_sensor::draw()` -> 10-layer `history_build_geometry` & `blip_build_geometry`.
    pub fn build_draw_quads(&mut self, out: &mut Vec<SensorDrawQuad>) {
        let mut scratch = [SensorDrawQuad::default(); MAX_DRAW_QUADS];
        let count = unsafe {
            h3_jammer_build_draw_quads(
                self.ptr_mut(),
                scratch.as_mut_ptr(),
                MAX_DRAW_QUADS as i32,
            )
        };
        out.clear();
        if count > 0 {
            out.extend_from_slice(&scratch[..(count as usize).min(MAX_DRAW_QUADS)]);
        }
    }

    /// Inspect one of the 8 `s_equipment_slot` entries.
    pub fn slot(&self, index: usize) -> EquipmentSlotView {
        let mut view = EquipmentSlotView::default();
        unsafe { h3_jammer_slot_info(self.ptr(), index as i32, &mut view) }
        view
    }

    /// `chud_find_slot_containing_point(slots, point, use_alternate_radius)`.
    pub fn containing_slot(&mut self, point: Vec3, use_alternate_radius: bool) -> Option<usize> {
        let p = [point.x, point.y, point.z];
        let idx = unsafe { h3_jammer_containing_slot(self.ptr_mut(), p.as_ptr(), use_alternate_radius) };
        if idx >= 0 {
            Some(idx as usize)
        } else {
            None
        }
    }

    /// `equipment_compute_orbit_point(slots, slot_index, sub_index, out)`.
    pub fn compute_orbit_point(&mut self, tick: i32, slot_index: usize, sub_index: i32) -> Vec3 {
        let mut out = [0.0f32; 3];
        unsafe {
            h3_jammer_compute_orbit_point(
                self.ptr_mut(),
                tick,
                slot_index as i32,
                sub_index,
                out.as_mut_ptr(),
            );
        }
        Vec3::new(out[0], out[1], out[2])
    }

    /// `c_chud_motion_sensor::enemies_nearby()`.
    pub fn enemies_nearby(
        &mut self,
        tick: i32,
        viewer: &SensorViewer,
        entities: &[SensorEntity],
    ) -> bool {
        unsafe {
            h3_jammer_enemies_nearby(
                self.ptr_mut(),
                tick,
                viewer,
                entities.as_ptr(),
                entities.len() as i32,
            )
        }
    }

    /// `object_velocity_exceeds_threshold(entity, sneak_forward)`.
    pub fn velocity_exceeds_threshold(&mut self, entity: &SensorEntity, sneak_forward: f32) -> bool {
        unsafe {
            h3_jammer_object_velocity_exceeds_threshold(self.ptr_mut(), entity, sneak_forward)
        }
    }

    /// `chud_motion_sensor_equipment_is_active_noise_maker(entity)`.
    pub fn is_active_noise_maker(&mut self, tick: i32, entity: &SensorEntity) -> bool {
        unsafe { h3_jammer_is_active_noise_maker(self.ptr_mut(), tick, entity) }
    }

    /// `periodic_function_evaluate(function, time)`.
    pub fn periodic_eval(function: i16, time: f32) -> f32 {
        unsafe { h3_jammer_periodic_eval(function, time) }
    }
}

impl Default for MotionSensorSystem {
    fn default() -> Self {
        Self::new(MotionSensorChudConfig::default())
    }
}
