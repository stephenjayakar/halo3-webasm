//! Adapter for Halo 3's PC raw mouse and analog stick look pipeline:
//! - `port/sdk/input/keyboard_mouse.c` (`sqrt_approx`, `mouse_look_scale`,
//!   `port_input_mouse_look`, 500 ms `port_input_mouse_aiming` aim-assist suppression)
//! - `source/interface/c_player_profile.cpp` (10-level horizontal/vertical sensitivity tables)
//! - `source/input/input_abstraction.cpp` (thumbstick squaring, presets 0..3,
//!   `look_inverted`, `flight_stick`, raw mouse look lines 498-510)
//! - `source/items/weapons.cpp` (`weapon_get_pitch_throttling`, `weapon_get_zoom_magnification`)
//! - `source/units/units.cpp` (`unit_get_zoom_magnification`)
//! - `source/game/players.cpp` (`unit_get_camera_info`)
//! - `source/game/player_control.cpp` (`evaluate_piecewise_linear_function`,
//!   `user_currently_piloting_aircraft`, lines 1018-1277 look/seat/zoom/aim-assist,
//!   `player_control_modify_desired_angles_internal`, on-foot autolevel timer)
//! - `port/app/features/high_hz_interpolation.cpp` (`frame_pitch`, `vehicle_pitch_range_turn`)

use serde::{Deserialize, Serialize};

use crate::math::Vec3;

/// `source/units/vehicle_types.h`: `enum e_vehicle_type`.
pub const VEHICLE_TYPE_HUMAN_TANK: i32 = 0;
pub const VEHICLE_TYPE_HUMAN_JEEP: i32 = 1;
pub const VEHICLE_TYPE_HUMAN_BOAT: i32 = 2;
pub const VEHICLE_TYPE_ALIEN_SCOUT: i32 = 3;
pub const VEHICLE_TYPE_ALIEN_FIGHTER: i32 = 4;
pub const VEHICLE_TYPE_TURRET: i32 = 5;
pub const VEHICLE_TYPE_MANTIS: i32 = 6;
pub const VEHICLE_TYPE_VTOL: i32 = 7;
pub const VEHICLE_TYPE_CHOPPER: i32 = 8;
pub const VEHICLE_TYPE_GUARDIAN: i32 = 9;
pub const VEHICLE_TYPE_NONE: i32 = 11;

pub fn vehicle_type_from_kind(kind: &str) -> i32 {
    match kind {
        "human_tank" => VEHICLE_TYPE_HUMAN_TANK,
        "human_jeep" => VEHICLE_TYPE_HUMAN_JEEP,
        "human_boat" => VEHICLE_TYPE_HUMAN_BOAT,
        "alien_scout" => VEHICLE_TYPE_ALIEN_SCOUT,
        "alien_fighter" => VEHICLE_TYPE_ALIEN_FIGHTER,
        "turret" => VEHICLE_TYPE_TURRET,
        "mantis" => VEHICLE_TYPE_MANTIS,
        "vtol" => VEHICLE_TYPE_VTOL,
        "chopper" => VEHICLE_TYPE_CHOPPER,
        "guardian" => VEHICLE_TYPE_GUARDIAN,
        _ => VEHICLE_TYPE_NONE,
    }
}

/// Extracted from `globals/globals.globals` (`player control` + `@player information`).
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Constants {
    pub magnetism_scale: f32,
    pub magnetism_limit: f32,
    pub look_default_pitch_rate: f32,
    pub look_default_yaw_rate: f32,
    pub look_acceleration_threshold: f32,
    pub look_yaw_acceleration_time: f32,
    pub look_yaw_acceleration_scale: f32,
    pub look_pitch_acceleration_time: f32,
    pub look_pitch_acceleration_scale: f32,
    pub recenter_scale: f32,
    pub stun_turning_penalty: f32,
    pub player_zoom_magnification_min: f32,
    pub player_zoom_magnification_max: f32,
    pub player_zoom_level_count: i32,
    pub minimum_autolevelling_ticks: i32,
    pub look_function_count: i32,
    pub look_function: [f32; 16],
}

/// JSON payload emitted by `tools/player_look.py` (or `globals.globals`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ConstantsDef {
    pub magnetism_scale: f32,
    pub magnetism_limit: f32,
    pub look_default_pitch_rate: f32,
    pub look_default_yaw_rate: f32,
    pub look_acceleration_threshold: f32,
    pub look_yaw_acceleration_time: f32,
    pub look_yaw_acceleration_scale: f32,
    pub look_pitch_acceleration_time: f32,
    pub look_pitch_acceleration_scale: f32,
    pub recenter_scale: f32,
    pub stun_turning_penalty: f32,
    pub player_zoom_magnification_min: f32,
    pub player_zoom_magnification_max: f32,
    pub player_zoom_level_count: i32,
    pub minimum_autolevelling_ticks: i32,
    pub look_function: Vec<f32>,
}

impl From<&ConstantsDef> for Constants {
    fn from(d: &ConstantsDef) -> Self {
        let mut func = [0.0f32; 16];
        let count = d.look_function.len().min(func.len());
        func[..count].copy_from_slice(&d.look_function[..count]);
        Self {
            magnetism_scale: d.magnetism_scale,
            magnetism_limit: d.magnetism_limit,
            look_default_pitch_rate: d.look_default_pitch_rate,
            look_default_yaw_rate: d.look_default_yaw_rate,
            look_acceleration_threshold: d.look_acceleration_threshold,
            look_yaw_acceleration_time: d.look_yaw_acceleration_time,
            look_yaw_acceleration_scale: d.look_yaw_acceleration_scale,
            look_pitch_acceleration_time: d.look_pitch_acceleration_time,
            look_pitch_acceleration_scale: d.look_pitch_acceleration_scale,
            recenter_scale: d.recenter_scale,
            stun_turning_penalty: d.stun_turning_penalty,
            player_zoom_magnification_min: d.player_zoom_magnification_min,
            player_zoom_magnification_max: d.player_zoom_magnification_max,
            player_zoom_level_count: d.player_zoom_level_count,
            minimum_autolevelling_ticks: d.minimum_autolevelling_ticks,
            look_function_count: count as i32,
            look_function: func,
        }
    }
}

/// PC mouse config (`port/sdk/runtime/port_config.c`) and controller profile preferences
/// (`source/interface/c_player_profile.cpp`, `source/input/input_abstraction.cpp`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Settings {
    pub mouse_sensitivity: f32,
    pub mouse_acceleration: f32,
    pub mouse_zoom_sensitivity: f32,
    pub mouse_vehicle_sensitivity: f32,
    pub horizontal_look_sensitivity: f32,
    pub vertical_look_sensitivity: f32,
    pub joystick_preset: i16,
    pub raw_mouse: u8,
    pub invert_mouse_y: u8,
    pub look_inverted: u8,
    pub flight_stick: u8,
    pub autolevel_enabled: u8,
    pub precision: u8,
}

impl Default for Settings {
    fn default() -> Self {
        Self::pc_defaults()
    }
}

impl Settings {
    /// Compiled defaults from `port/sdk/runtime/port_config.c` and
    /// `source/input/input_abstraction.cpp::input_abstraction_get_default_preferences`.
    pub fn pc_defaults() -> Self {
        Self {
            mouse_sensitivity: 1.0,
            mouse_acceleration: 0.0,
            mouse_zoom_sensitivity: 1.0,
            mouse_vehicle_sensitivity: 1.0,
            horizontal_look_sensitivity: 120.0,
            vertical_look_sensitivity: 60.0,
            joystick_preset: 0,
            raw_mouse: 1,
            invert_mouse_y: 0,
            look_inverted: 0,
            flight_stick: 0,
            autolevel_enabled: 0,
            precision: 0,
        }
    }

    pub fn with_profile_level(mut self, level: i32) -> Self {
        let (h, v) = profile_sensitivity(level);
        self.horizontal_look_sensitivity = h;
        self.vertical_look_sensitivity = v;
        self
    }

    /// Enforce the exact `[input]` bounds from `port/sdk/runtime/port_config.c`.
    pub fn clamped(mut self) -> Self {
        self.mouse_sensitivity = self.mouse_sensitivity.clamp(0.1, 10.0);
        self.mouse_acceleration = self.mouse_acceleration.clamp(0.0, 2.0);
        self.mouse_zoom_sensitivity = self.mouse_zoom_sensitivity.clamp(0.1, 3.0);
        self.mouse_vehicle_sensitivity = self.mouse_vehicle_sensitivity.clamp(0.1, 3.0);
        self.joystick_preset = self.joystick_preset.clamp(0, 3);
        self.raw_mouse = u8::from(self.raw_mouse != 0);
        self.invert_mouse_y = u8::from(self.invert_mouse_y != 0);
        self.look_inverted = u8::from(self.look_inverted != 0);
        self.flight_stick = u8::from(self.flight_stick != 0);
        self.autolevel_enabled = u8::from(self.autolevel_enabled != 0);
        self.precision = u8::from(self.precision != 0);
        self
    }
}

/// Seat or biped camera look/clamp parameters for `player_control_get_controller_input`
/// and `player_control_modify_desired_angles_internal`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct SeatParams {
    pub seat_flags: u32,
    pub vehicle_type: i32,
    pub yaw_rate_bounds: [f32; 2],
    pub pitch_rate_bounds: [f32; 2],
    pub speed_reference_bounds: [f32; 2],
    pub speed_exponent: f32,
    pub interpolation_ticks: f32,
    pub left_aiming_angle: f32,
    pub right_aiming_angle: f32,
    pub pitch_auto_level: f32,
    pub pitch_range: [f32; 2],
    pub pitch_lower_margin: f32,
    pub pitch_upper_margin: f32,
    pub pitch_recenter_rate: f32,
    pub camera_flags: u16,
    pub in_seat: u8,
    #[serde(default)]
    pub _pad: u8,
}

impl SeatParams {
    pub fn on_foot() -> Self {
        Self {
            vehicle_type: VEHICLE_TYPE_NONE,
            in_seat: 0,
            ..Self::default()
        }
    }
}

/// Weapon pitch throttling, zoom magnification, and 3P support pitch bounds.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct WeaponParams {
    pub primary_flags: u32,
    pub third_person_pitch_bounds: [f32; 2],
    pub zoom_level_count: i16,
    #[serde(default)]
    pub _pad: i16,
    pub zoom_magnification_min: f32,
    pub zoom_magnification_max: f32,
    pub pitch_min: [f32; 2],
    pub pitch_max: [f32; 2],
    pub pitch_exponent: [f32; 2],
    #[serde(default)]
    pub firing_error_fraction: [f32; 2],
    #[serde(default)]
    pub has_weapon: [u8; 2],
    #[serde(default)]
    pub _pad2: [u8; 2],
}

impl WeaponParams {
    pub fn unarmed() -> Self {
        Self {
            zoom_magnification_min: 1.0,
            zoom_magnification_max: 1.0,
            ..Self::default()
        }
    }
}

/// Per-pass input sample (runs on every render pass at display refresh rate, or per sim tick).
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct FrameInput {
    pub world_seconds_elapsed: f32,
    pub game_seconds_elapsed: f32,
    pub tick_length: f32,
    pub ticks_per_second: f32,
    pub mouse_dx: f32,
    pub mouse_dy: f32,
    pub now_ms: u32,
    pub stick_lx: i16,
    pub stick_ly: i16,
    pub stick_rx: i16,
    pub stick_ry: i16,
    pub key_move_x: f32,
    pub key_move_y: f32,
    pub nonraw_mouse_x: f32,
    pub nonraw_mouse_y: f32,
    pub parent_velocity: Vec3,
    pub parent_forward: Vec3,
    pub parent_up: Vec3,
    pub root_forward: Vec3,
    pub stun_look_difficulty_scale: f32,
    pub aim_assist_yaw: f32,
    pub aim_assist_pitch: f32,
    pub aim_assist_scale: f32,
    pub zoom_level: i16,
    pub look_allowed: u8,
    pub mouse_moved: u8,
    pub nonraw_mouse_moved: u8,
    pub gamepad_connected: u8,
    pub _pad: [u8; 2],
}

impl Default for FrameInput {
    fn default() -> Self {
        Self {
            world_seconds_elapsed: 1.0 / 30.0,
            game_seconds_elapsed: 1.0 / 30.0,
            tick_length: 1.0 / 30.0,
            ticks_per_second: 30.0,
            mouse_dx: 0.0,
            mouse_dy: 0.0,
            now_ms: 0,
            stick_lx: 0,
            stick_ly: 0,
            stick_rx: 0,
            stick_ry: 0,
            key_move_x: 0.0,
            key_move_y: 0.0,
            nonraw_mouse_x: 0.0,
            nonraw_mouse_y: 0.0,
            parent_velocity: Vec3::ZERO,
            parent_forward: Vec3::new(1.0, 0.0, 0.0),
            parent_up: Vec3::new(0.0, 0.0, 1.0),
            root_forward: Vec3::ZERO,
            stun_look_difficulty_scale: 0.0,
            aim_assist_yaw: 0.0,
            aim_assist_pitch: 0.0,
            aim_assist_scale: 0.0,
            zoom_level: -1,
            look_allowed: 1,
            mouse_moved: 0,
            nonraw_mouse_moved: 0,
            gamepad_connected: 0,
            _pad: [0; 2],
        }
    }
}

/// Persistent per-player look state across render passes and simulation ticks.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct State {
    pub yaw: f32,
    pub pitch: f32,
    pub minimum_pitch: f32,
    pub maximum_pitch: f32,
    pub yaw_acceleration_time: f32,
    pub pitch_acceleration_time: f32,
    pub autolevel_time: f32,
    pub pitch_kick: f32,
    pub pitch_kick_ticks: i32,
    pub raw_last_poll_ms: u32,
    pub raw_last_motion_ms: u32,
    pub raw_moved: u8,
    pub autolevel: u8,
    pub aim_assist_valid: u8,
    pub _pad: u8,
}

impl Default for State {
    fn default() -> Self {
        Self::new(0.0, 0.0)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct StepResult {
    pub yaw: f32,
    pub pitch: f32,
    pub yaw_delta: f32,
    pub pitch_delta: f32,
    pub vehicle_pitch: f32,
    pub throttle_x: f32,
    pub throttle_y: f32,
    pub effective_yaw_speed: f32,
    pub effective_pitch_speed: f32,
    pub zoom_magnification: f32,
    pub raw_look: u8,
    pub mouse_aiming: u8,
    pub aim_assist_applied: u8,
    pub piloting_aircraft: u8,
}

const _: () = assert!(
    size_of::<Constants>() == 128
        && size_of::<Settings>() == 32
        && size_of::<SeatParams>() == 76
        && size_of::<WeaponParams>() == 60
        && size_of::<FrameInput>() == 124
        && size_of::<State>() == 48
        && size_of::<StepResult>() == 44
);

extern "C" {
    fn h3_player_look_profile_sensitivity(
        level: i32,
        horizontal_deg_s: *mut f32,
        vertical_deg_s: *mut f32,
    );
    fn h3_player_look_reset(state: *mut State, yaw: f32, pitch: f32);
    fn h3_player_look_set_pitch_kick(state: *mut State, kick: f32, ticks: i32);
    fn h3_player_look_sample(
        state: *mut State,
        constants: *const Constants,
        settings: *const Settings,
        seat: *const SeatParams,
        weapon: *const WeaponParams,
        io: *const FrameInput,
        out: *mut StepResult,
        look: *mut [f32; 2],
    );
    fn h3_player_look_vehicle_pitch_display(
        look_dir: *const Vec3,
        before_fwd: *const Vec3,
        before_up: *const Vec3,
        after_fwd: *const Vec3,
        after_up: *const Vec3,
        t: f32,
        pitch_lower: f32,
        pitch_upper: f32,
        out_dir: *mut Vec3,
    ) -> bool;
}

/// Controller sensitivity preset 0..=9 (`c_player_profile.cpp::propagate_settings`).
pub fn profile_sensitivity(level: i32) -> (f32, f32) {
    let mut h = 0.0f32;
    let mut v = 0.0f32;
    unsafe { h3_player_look_profile_sensitivity(level, &mut h, &mut v) };
    (h, v)
}

impl State {
    pub fn new(yaw: f32, pitch: f32) -> Self {
        let mut s = Self {
            yaw: 0.0,
            pitch: 0.0,
            minimum_pitch: -1.4922565,
            maximum_pitch: 1.4922565,
            yaw_acceleration_time: 0.0,
            pitch_acceleration_time: 0.0,
            autolevel_time: 0.0,
            pitch_kick: 0.0,
            pitch_kick_ticks: 0,
            raw_last_poll_ms: 0,
            raw_last_motion_ms: 0,
            raw_moved: 0,
            autolevel: 0,
            aim_assist_valid: 0,
            _pad: 0,
        };
        s.reset(yaw, pitch);
        s
    }

    pub fn reset(&mut self, yaw: f32, pitch: f32) {
        unsafe { h3_player_look_reset(self, yaw, pitch) };
    }

    pub fn set_pitch_kick(&mut self, kick: f32, ticks: i32) {
        unsafe { h3_player_look_set_pitch_kick(self, kick, ticks) };
    }

    pub fn step(
        &mut self,
        constants: &Constants,
        settings: &Settings,
        seat: &SeatParams,
        weapon: &WeaponParams,
        io: &FrameInput,
    ) -> StepResult {
        self.sample(constants, settings, seat, weapon, io, &mut [0.; 2])
    }

    pub fn sample(
        &mut self, constants: &Constants, settings: &Settings, seat: &SeatParams,
        weapon: &WeaponParams, io: &FrameInput, axes: &mut [f32; 2],
    ) -> StepResult {
        let mut out = StepResult::default();
        unsafe {
            h3_player_look_sample(self, constants, settings, seat, weapon, io, &mut out, axes);
        }
        out
    }

    /// Signed `[-pi, pi]` yaw view matching `BipedBody.yaw` without altering Halo 3's `[0, 2*pi]` state.
    pub fn yaw_signed(&self) -> f32 {
        if self.yaw > core::f32::consts::PI {
            self.yaw - core::f32::consts::TAU
        } else {
            self.yaw
        }
    }
}

/// High-Hz display vehicle-frame pitch-limit ride (`high_hz_interpolation.cpp::vehicle_pitch_range_turn`).
pub fn vehicle_pitch_display(
    look_dir: Vec3,
    before_fwd: Vec3,
    before_up: Vec3,
    after_fwd: Vec3,
    after_up: Vec3,
    t: f32,
    pitch_range: [f32; 2],
) -> (Vec3, bool) {
    let mut out = look_dir;
    let turned = unsafe {
        h3_player_look_vehicle_pitch_display(
            &look_dir,
            &before_fwd,
            &before_up,
            &after_fwd,
            &after_up,
            t,
            pitch_range[0],
            pitch_range[1],
            &mut out,
        )
    };
    (out, turned)
}
