//! Adapter for Halo 3's `c_vehicle_type_alien_scout` (Ghost, Mauler/Prowler, Wraith)
//! and Havok anti-gravity suspension compiled directly from `native/vehicle_scout.cpp.in`.
use std::ffi::c_void;

use serde::Deserialize;

use crate::{
    bvh::CollisionMesh,
    math::{yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput, BTN_BOOST, BTN_JUMP},
    sandbox::GRAVITY,
    vehicles::{axes, Vehicle},
};

#[derive(Clone, Debug, Deserialize)]
pub struct SpeedFunction {
    pub minimum: f32,
    pub maximum: f32,
    pub response: f32,
    pub speed_scale: f32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AntiGravityPoint {
    pub pos: Vec3,
    pub node_pos: Vec3,
    pub root_node: bool,
    pub flags: u32,
    pub strength: f32,
    pub offset: f32,
    pub height: f32,
    pub damping: f32,
    pub normal_k1: f32,
    pub normal_k0: f32,
    pub radius: f32,
    pub damage_region: i16,
    pub damage_errors: [f32; 5],
}

#[derive(Clone, Debug, Deserialize)]
pub struct Definition {
    pub overdampen_cusp_angle: f32,
    pub overdampen_exponent: f32,
    pub forward_speed: f32,
    pub reverse_speed: f32,
    pub acceleration: f32,
    pub deceleration: f32,
    pub left_speed: f32,
    pub right_speed: f32,
    pub lateral_acceleration: f32,
    pub lateral_deceleration: f32,
    pub control_type: i8,
    #[serde(default)]
    pub camera_flags: u8,
    pub drag: f32,
    pub minimum_deceleration: f32,
    pub turning_scale: f32,
    pub engine: SpeedFunction,
    pub contrail: SpeedFunction,
    pub minimum_effect_rate: f32,
    pub maximum_effect_rate: f32,
    pub steering_interpolation_scale: f32,
    pub steering_maximum_angle: f32,
    pub anti_gravity_modulation: f32,
    pub steering_scale: f32,
    pub gravity_scale: f32,
    pub driver_powerup_time: f32,
    pub driver_powerdown_time: f32,
    pub unit_flags: u32,
    pub boost_params: [f32; 5],
    pub anti_gravity_points: Vec<AntiGravityPoint>,
}

#[repr(C)]
#[derive(Clone, Debug, Default)]
pub struct State {
    pub engine_phase: f32,
    pub engine_power: f32,
    pub contrail: f32,
    pub steering: f32,
    pub hover: f32,
    pub gear_position: f32,
    pub steering_animation: f32,
    animation_marker: u32,
    pub throttle_scale: f32,
    pub boost_time: f32,
    pub boost_decay_time: f32,
    pub function_value: f32,
    pub vehicle_flags: u32,
    pub airborne_ticks: u32,
    pub braking_ticks: u32,
    pub sim_ticks: u32,
    pub active_points: u32,
}

#[repr(C)]
struct RawHandling {
    overdampen_cusp_angle: f32,
    overdampen_exponent: f32,
    forward_speed: f32,
    reverse_speed: f32,
    acceleration: f32,
    deceleration: f32,
    left_speed: f32,
    right_speed: f32,
    lateral_acceleration: f32,
    lateral_deceleration: f32,
    control_type: i8,
    camera_flags: u8,
    _pad: u16,
    drag: f32,
    minimum_deceleration: f32,
    turning_scale: f32,
    engine: [f32; 5],
    contrail: [f32; 5],
    minimum_effect_rate: f32,
    maximum_effect_rate: f32,
    steering_interpolation_scale: f32,
    steering_maximum_angle: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct RawPointDef {
    flags: u32,
    antigrav_strength: f32,
    antigrav_offset: f32,
    antigrav_height: f32,
    antigrav_damp_factor: f32,
    antigrav_normal_k1: f32,
    antigrav_normal_k0: f32,
    radius: f32,
    damage_source_region_index: i16,
    _pad: i16,
    runtime_damage_state_errors: [f32; 5],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PointInput {
    marker_position: Vec3,
    node_position: Vec3,
    def: RawPointDef,
    is_root_node: i32,
}

#[repr(C)]
struct Control {
    basis: [Vec3; 3],
    inertia: [Vec3; 3],
    inverse_inertia: [Vec3; 3],
    pos: Vec3,
    center_of_mass: Vec3,
    facing: Vec3,
    throttle: Vec3,
    velocity: Vec3,
    angular: Vec3,
    mass: f32,
    gravity: f32,
    anti_gravity_modulation: f32,
    steering_scale: f32,
    driver_powerup_time: f32,
    driver_powerdown_time: f32,
    boost_fraction: f32,
    unit_flags: u32,
    control_flags: u32,
    driver: i32,
    player: i32,
    hull_contact: i32,
    point_count: i32,
    commanded: i32,
}

type RayFn = extern "C" fn(
    ctx: *mut c_void,
    start: *const Vec3,
    vector: *const Vec3,
    fraction: *mut f32,
    normal: *mut Vec3,
    flags: *mut u32,
) -> bool;

const _: () = assert!(
    size_of::<State>() == 68
        && size_of::<RawHandling>() == 112
        && size_of::<RawPointDef>() == 56
        && size_of::<PointInput>() == 84
        && size_of::<Control>() == 236
);

#[no_mangle]
pub extern "C" fn h3_scout_fmod(x: f64, y: f64) -> f64 {
    x % y
}

extern "C" {
    fn h3_alien_scout(
        state: &mut State,
        io: &mut Control,
        handling: &RawHandling,
        boost: &[f32; 5],
        points: *const PointInput,
        ray_fn: RayFn,
        ray_ctx: *mut c_void,
    );
}

fn transform(basis: [Vec3; 3], v: Vec3) -> Vec3 {
    basis[0] * v.x + basis[1] * v.y + basis[2] * v.z
}

fn quat_rotate(q: [f32; 4], v: Vec3) -> Vec3 {
    let a = Vec3::new(q[0], q[1], q[2]);
    let b = a.cross(v) * 2.0;
    v + b * q[3] + a.cross(b)
}

fn local_tensors(mass: f32, moments: Vec3, q: [f32; 4]) -> ([Vec3; 3], [Vec3; 3]) {
    let mut tensor = [Vec3::ZERO; 3];
    let mut inverse = [Vec3::ZERO; 3];
    for (axis, moment) in [
        (Vec3::new(1.0, 0.0, 0.0), moments.x),
        (Vec3::new(0.0, 1.0, 0.0), moments.y),
        (Vec3::UP, moments.z),
    ] {
        let axis = quat_rotate(q, axis);
        let m = moment * mass;
        for (i, x) in [axis.x, axis.y, axis.z].into_iter().enumerate() {
            tensor[i] += axis * (x * m);
            inverse[i] += axis * (x / m);
        }
    }
    (tensor, inverse)
}

extern "C" fn scout_raycast(
    ctx: *mut c_void,
    start: *const Vec3,
    vector: *const Vec3,
    fraction: *mut f32,
    normal: *mut Vec3,
    flags: *mut u32,
) -> bool {
    let world = unsafe { &*(ctx as *const CollisionMesh) };
    let origin = unsafe { *start };
    let dir = unsafe { *vector };
    let len = dir.len();
    if len <= 1e-6 {
        return false;
    }
    let Some(hit) = world.raycast(origin, dir * (1.0 / len), len) else {
        return false;
    };
    let tri_flags = world.tris[hit.tri_idx as usize].flags;
    unsafe {
        *fraction = (hit.t / len).clamp(0.0, 1.0);
        *normal = hit.normal;
        // havok_vehicle_physics.cpp::havok_vehicle_physics_compute tests bit 6
        // for slip surfaces (matching TRI_FLAG_SLIP 0x4000 in vehicle_drive.rs).
        *flags = if (tri_flags & 0x4000) != 0 { 1 << 6 } else { 0 };
    }
    true
}

impl Vehicle {
    pub fn control_scout(
        &mut self,
        d: &crate::vehicles::Definition,
        world: &CollisionMesh,
        input: Option<PlayerInput>,
        player: bool,
    ) {
        let Some(scout) = d.scout.as_ref() else {
            return;
        };
        let basis = axes(self.rot);
        let i = input.unwrap_or_default();
        let driven = input.is_some();
        let (com_local, mass, moments, q) = d.inertia;
        if mass <= 0.0 {
            return;
        }
        let (inertia, inverse_inertia) = local_tensors(mass, moments, q);
        let center_of_mass = self.pos + transform(basis, com_local);

        let handling = RawHandling {
            overdampen_cusp_angle: scout.overdampen_cusp_angle,
            overdampen_exponent: scout.overdampen_exponent,
            forward_speed: scout.forward_speed,
            reverse_speed: scout.reverse_speed,
            acceleration: scout.acceleration,
            deceleration: scout.deceleration,
            left_speed: scout.left_speed,
            right_speed: scout.right_speed,
            lateral_acceleration: scout.lateral_acceleration,
            lateral_deceleration: scout.lateral_deceleration,
            control_type: scout.control_type,
            camera_flags: scout.camera_flags,
            _pad: 0,
            drag: scout.drag,
            minimum_deceleration: scout.minimum_deceleration,
            turning_scale: scout.turning_scale,
            engine: [
                0.0,
                scout.engine.minimum,
                scout.engine.maximum,
                scout.engine.response,
                scout.engine.speed_scale,
            ],
            contrail: [
                0.0,
                scout.contrail.minimum,
                scout.contrail.maximum,
                scout.contrail.response,
                scout.contrail.speed_scale,
            ],
            minimum_effect_rate: scout.minimum_effect_rate,
            maximum_effect_rate: scout.maximum_effect_rate,
            steering_interpolation_scale: scout.steering_interpolation_scale,
            steering_maximum_angle: scout.steering_maximum_angle,
        };

        let mut points = [PointInput::default(); 16];
        let count = scout.anti_gravity_points.len().min(16);
        for (dst, src) in points.iter_mut().zip(scout.anti_gravity_points.iter()) {
            *dst = PointInput {
                marker_position: self.pos + transform(basis, src.pos),
                node_position: src.node_pos,
                def: RawPointDef {
                    flags: src.flags,
                    antigrav_strength: src.strength,
                    antigrav_offset: src.offset,
                    antigrav_height: src.height,
                    antigrav_damp_factor: src.damping,
                    antigrav_normal_k1: src.normal_k1,
                    antigrav_normal_k0: src.normal_k0,
                    radius: src.radius,
                    damage_source_region_index: src.damage_region,
                    _pad: 0,
                    runtime_damage_state_errors: src.damage_errors,
                },
                is_root_node: src.root_node as i32,
            };
        }

        let gravity_scale = if scout.gravity_scale > 0.0 {
            scout.gravity_scale
        } else {
            1.0
        };
        let mut control = Control {
            basis,
            inertia,
            inverse_inertia,
            pos: self.pos,
            center_of_mass,
            facing: if driven {
                yaw_pitch_to_dir(i.yaw, i.pitch)
            } else {
                basis[0]
            },
            throttle: if driven {
                Vec3::new(i.move_fwd, -i.move_right, 0.0).clamp_len(1.0)
            } else {
                Vec3::ZERO
            },
            velocity: self.velocity,
            angular: self.angular,
            mass,
            gravity: GRAVITY * gravity_scale,
            anti_gravity_modulation: scout.anti_gravity_modulation,
            steering_scale: scout.steering_scale,
            driver_powerup_time: scout.driver_powerup_time,
            driver_powerdown_time: scout.driver_powerdown_time,
            boost_fraction: 0.0,
            unit_flags: scout.unit_flags,
            control_flags: if driven {
                (if i.held(BTN_JUMP) { 2 } else { 0 })
                    | (if i.held(BTN_BOOST) { 0x800 } else { 0 })
            } else {
                0
            },
            driver: driven as i32,
            player: player as i32,
            hull_contact: self.flip.grounded as i32,
            point_count: count as i32,
            commanded: 0,
        };

        unsafe {
            h3_alien_scout(
                &mut self.scout,
                &mut control,
                &handling,
                &scout.boost_params,
                points.as_ptr(),
                scout_raycast,
                world as *const CollisionMesh as *mut c_void,
            );
        }

        self.velocity = control.velocity;
        self.angular = control.angular;
        self.gravity = gravity_scale;
        self.commanded = control.commanded != 0;
        self.turn = self.scout.steering_animation;
        self.boost = (control.boost_fraction > 0.0) as u32;
        self.braking = self.scout.braking_ticks as i32;
        self.engine.rpm = self.scout.engine_power;
        self.drive.contacts = self.scout.active_points;
        self.drive.overlay = [self.scout.hover, control.boost_fraction];
    }
}
