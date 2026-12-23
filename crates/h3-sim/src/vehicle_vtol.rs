//! Adapter for the compiled Halo 3 VTOL controller (`units/vehicle_type_vtol.cpp`,
//! `units/vehicle_type_component.cpp`, `units/units.cpp`, `physics/havok_vehicle_physics.cpp`).
//! All physics gains, lift bands, marker offsets, seat power ramp, and mapping curves come
//! from the authored tag definition and processed MCC cache block.
use serde::Deserialize;

use crate::{
    bvh::CollisionMesh,
    math::{yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput, BTN_BOOST, BTN_CROUCH, BTN_JUMP},
    sandbox::GRAVITY,
    vehicle_drive::orientation,
    vehicles::{axes, Vehicle},
};

#[derive(Clone, Debug, Deserialize)]
pub struct Definition {
    pub turning: [f32; 3],
    pub params: [f32; 23],
    pub left_marker: Vec3,
    pub right_marker: Vec3,
    pub powered_seat: [f32; 2],
    pub gear_speed: Vec<[f32; 3]>,
    pub gear_power: Vec<[f32; 3]>,
}

#[repr(C)]
#[derive(Clone, Debug)]
pub struct State {
    pub m_steering: f32,
    pub m_turn_position: f32,
    pub target_altitude: f32,
    pub engine_a: [u8; 4],
    pub engine_b: [u8; 4],
    pub left_angles: [f32; 2],
    pub left_angles2: [f32; 2],
    pub right_angles: [f32; 2],
    pub right_angles2: [f32; 2],
    pub left_velocity: [f32; 2],
    pub left_velocity2: [f32; 2],
    pub right_velocity: [f32; 2],
    pub right_velocity2: [f32; 2],
    pub animation_ids: [u32; 2],
    pub lift: f32,
    pub seat_power: [f32; 2],
    pub tick: u32,
    pub flags: u32,
}

impl Default for State {
    fn default() -> Self {
        Self {
            m_steering: 0.0,
            m_turn_position: 0.0,
            target_altitude: 0.0,
            engine_a: [0; 4],
            engine_b: [0; 4],
            left_angles: [0.0; 2],
            left_angles2: [0.0; 2],
            right_angles: [0.0; 2],
            right_angles2: [0.0; 2],
            left_velocity: [0.0; 2],
            left_velocity2: [0.0; 2],
            right_velocity: [0.0; 2],
            right_velocity2: [0.0; 2],
            animation_ids: [!0u32; 2],
            lift: 0.0,
            seat_power: [0.0; 2],
            tick: 0,
            flags: 0,
        }
    }
}

#[repr(C)]
struct Params {
    turning: [f32; 3],
    fields: [f32; 23],
    powered_seat: [f32; 2],
    gear_speed: [[f32; 3]; 8],
    gear_power: [[f32; 3]; 4],
    gear_speed_count: i32,
    gear_power_count: i32,
}

#[repr(C)]
struct Control {
    basis: [Vec3; 3],
    inverse_inertia: [Vec3; 3],
    position: Vec3,
    center_of_mass: Vec3,
    left_marker: Vec3,
    right_marker: Vec3,
    facing: Vec3,
    aiming: Vec3,
    throttle: Vec3,
    velocity: Vec3,
    angular: Vec3,
    mass: f32,
    gravity: f32,
    engine_left: f32,
    engine_right: f32,
    engine_power: f32,
    engine_rpm: f32,
    gear_position: f32,
    flags: u32,
    driver: u32,
    player: u32,
    active: u32,
}

const _: () = assert!(
    size_of::<State>() == 112 && size_of::<Params>() == 264 && size_of::<Control>() == 224
);

extern "C" {
    fn h3_vtol(state: &mut State, io: &mut Control, params: &Params);
}

fn transform(basis: [Vec3; 3], v: Vec3) -> Vec3 {
    basis[0] * v.x + basis[1] * v.y + basis[2] * v.z
}

fn local_inverse_inertia(mass: f32, moments: Vec3, q: [f32; 4]) -> [Vec3; 3] {
    let mut inverse = [Vec3::ZERO; 3];
    for (axis, moment) in [
        (Vec3::new(1., 0., 0.), moments.x),
        (Vec3::new(0., 1., 0.), moments.y),
        (Vec3::UP, moments.z),
    ] {
        let axis = orientation(q, axis);
        let inv = (moment * mass).recip();
        for (i, x) in [axis.x, axis.y, axis.z].into_iter().enumerate() {
            inverse[i] += axis * (x * inv);
        }
    }
    inverse
}

fn pack_params(vtol: &Definition) -> Params {
    let mut gear_speed = [[0.0f32; 3]; 8];
    let gear_speed_count = vtol.gear_speed.len().min(gear_speed.len());
    gear_speed[..gear_speed_count].copy_from_slice(&vtol.gear_speed[..gear_speed_count]);
    let mut gear_power = [[0.0f32; 3]; 4];
    let gear_power_count = vtol.gear_power.len().min(gear_power.len());
    gear_power[..gear_power_count].copy_from_slice(&vtol.gear_power[..gear_power_count]);
    Params {
        turning: vtol.turning,
        fields: vtol.params,
        powered_seat: vtol.powered_seat,
        gear_speed,
        gear_power,
        gear_speed_count: gear_speed_count as i32,
        gear_power_count: gear_power_count as i32,
    }
}

impl Vehicle {
    pub(crate) fn control_vtol(
        &mut self,
        d: &crate::vehicles::Definition,
        _world: &CollisionMesh,
        input: Option<PlayerInput>,
        player: bool,
    ) {
        let Some(vtol) = d.vtol.as_ref() else { return };
        let basis = axes(self.rot);
        let driven = input.is_some();
        let i = input.unwrap_or_default();
        let (local_com, mass, moments, q) = d.inertia;
        if mass <= 0.0 || moments.x <= 0.0 || moments.y <= 0.0 || moments.z <= 0.0 {
            return;
        }
        let inverse_inertia = local_inverse_inertia(mass, moments, q);
        let facing = if driven {
            yaw_pitch_to_dir(i.yaw, i.pitch)
        } else {
            basis[0]
        };
        let mut throttle = Vec3::new(i.move_fwd, -i.move_right, 0.0).clamp_len(1.0);
        if !player {
            throttle.z = (i.held(BTN_JUMP) as i32 - i.held(BTN_CROUCH) as i32) as f32;
        }
        let params = pack_params(vtol);
        let mut control = Control {
            basis,
            inverse_inertia,
            position: self.pos,
            center_of_mass: self.pos + transform(basis, local_com),
            left_marker: self.pos + transform(basis, vtol.left_marker),
            right_marker: self.pos + transform(basis, vtol.right_marker),
            facing,
            aiming: facing,
            throttle,
            velocity: self.velocity,
            angular: self.angular,
            mass,
            gravity: GRAVITY,
            engine_left: 0.0,
            engine_right: 0.0,
            engine_power: 0.0,
            engine_rpm: 0.0,
            gear_position: 0.0,
            flags: (if i.held(BTN_JUMP) { 2 } else { 0 })
                | (if i.held(BTN_BOOST) { 0x800 } else { 0 }),
            driver: driven as u32,
            player: player as u32,
            active: 0,
        };
        unsafe { h3_vtol(&mut self.vtol, &mut control, &params) };
        self.velocity = control.velocity;
        self.angular = control.angular;
        self.gravity = 1.0;
        self.turn = self.vtol.m_turn_position;
        self.engine.rpm = control.engine_rpm;
        self.engine.throttle = self.vtol.seat_power[0];
        self.boost = 0;
        self.drive.overlay = [control.engine_power, control.gear_position];
        self.commanded = control.active != 0;
    }
}
