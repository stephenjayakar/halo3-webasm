//! Adapter for units/vehicle_type_chopper.cpp, vehicle_utilities.cpp,
//! units.cpp boost/seat-power, and physics/havok_vehicle_physics.cpp.
use std::ffi::c_void;
use serde::Deserialize;

use crate::{
    bvh::CollisionMesh,
    clock::DT,
    math::{closest_point_on_triangle, yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput, BTN_BOOST, BTN_JUMP},
    sandbox::GRAVITY,
    source::Engine,
    vehicle_flight::local_tensors,
    vehicles::{axes, Vehicle},
};

#[derive(Clone, Debug, Deserialize)]
pub struct RotationMarker {
    pub pos: Vec3,
    pub forward: Vec3,
    pub left: Vec3,
    pub up: Vec3,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AntiGravityPoint {
    pub pos: Vec3,
    pub node_pos: Vec3,
    pub is_root_node: bool,
    pub radius: f32,
    pub height: f32,
    pub strength: f32,
    pub damping: f32,
    pub slope: [f32; 2],
}

#[derive(Clone, Debug, Deserialize)]
pub struct Definition {
    pub steering_control: [f32; 2],
    pub turning_control: [f32; 3],
    pub maximum_turn_angle: f32,
    pub lateral_force_scale: f32,
    pub lateral_acceleration: f32,
    pub maximum_lateral_velocity: f32,
    pub lateral_acceleration_exponent: f32,
    pub lateral_slip_velocity: f32,
    pub lateral_slip_exponent: f32,
    pub forward_slip_velocity: f32,
    pub forward_slip_exponent: f32,
    pub minimum_radius_scale: f32,
    pub steering_response_rate: f32,
    pub wheel_acceleration: f32,
    pub damping: f32,
    pub physics: [f32; 10],
    pub rotation_marker: RotationMarker,
    pub anti_gravity_points: Vec<AntiGravityPoint>,
    pub friction_node_positions: Vec<Vec3>,
    pub powerup_seconds: f32,
    pub powerdown_seconds: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct FfiState {
    turn_angle: f32,
    wheel_speed: f32,
    wheel_position: f32,
    steering_fraction: f32,
    stop_ticks: i32,
    brake_ticks: i32,
    grounded: i32,
    e_braking: i32,
    boost_time: f32,
    boost_decay_time: f32,
    throttle_scale: f32,
    vehicle_flags: u32,
}

impl Default for FfiState {
    fn default() -> Self {
        // units/vehicle_type_component.cpp case 8 initializes stop_counter.m_ticks = 254.
        Self {
            turn_angle: 0.0,
            wheel_speed: 0.0,
            wheel_position: 0.0,
            steering_fraction: 0.0,
            stop_ticks: 254,
            brake_ticks: 0,
            grounded: 0,
            e_braking: 0,
            boost_time: 0.0,
            boost_decay_time: 0.0,
            throttle_scale: 0.0,
            vehicle_flags: 0,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct State {
    native: FfiState,
    scratch: Vec<u32>,
    pub contacts: u32,
    pub slipping: u32,
    pub hover_contacts: u32,
    pub braking: bool,
    pub boost_fraction: f32,
}

impl State {
    pub fn turn_angle(&self) -> f32 { self.native.turn_angle }
    pub fn wheel_speed(&self) -> f32 { self.native.wheel_speed }
    pub fn wheel_position(&self) -> f32 { self.native.wheel_position }
    pub fn steering_fraction(&self) -> f32 { self.native.steering_fraction }
    pub fn throttle_scale(&self) -> f32 { self.native.throttle_scale }
    pub fn is_e_braking(&self) -> bool { self.native.e_braking != 0 }
    pub fn is_boosting(&self) -> bool { self.boost_fraction > 0.0 }
    pub fn boost_time(&self) -> f32 { self.native.boost_time }
    pub fn boost_decay_time(&self) -> f32 { self.native.boost_decay_time }
    pub fn stop_ticks(&self) -> i32 { self.native.stop_ticks }
    pub fn brake_ticks(&self) -> i32 { self.native.brake_ticks }
}

#[repr(C)]
struct FfiControl {
    pos: Vec3,
    basis: [Vec3; 3],
    center_of_mass: Vec3,
    inverse_inertia: [Vec3; 3],
    facing: Vec3,
    throttle: Vec3,
    velocity: Vec3,
    angular: Vec3,
    mass: f32,
    gravity: f32,
    control_flags: u32,
    driver: i32,
    player: u32,
    contacts: u32,
    slipping: u32,
    hover_contacts: u32,
    braking: i32,
    boost_fraction: f32,
    commanded: i32,
}

#[repr(C)]
struct FfiWheelInput {
    local_pos: Vec3,
    node_pos: Vec3,
    flags: u32,
    radius: f32,
    fraction_of_total_mass: f32,
    moving_friction_velocity_diff: f32,
    e_brake_moving_friction: f32,
    e_brake_friction: f32,
    e_brake_moving_friction_vel_diff: f32,
}

#[repr(C)]
struct FfiHoverInput {
    local_pos: Vec3,
    node_pos: Vec3,
    is_root_node: i32,
    radius: f32,
    height: f32,
    strength: f32,
    damping: f32,
    slope_k0: f32,
    slope_k1: f32,
}

#[repr(C)]
struct FfiDefinition {
    steering: [f32; 2],
    turning: [f32; 3],
    params: [f32; 13],
    physics: [f32; 10],
    rot_marker_pos: Vec3,
    rot_marker_rot: [Vec3; 3],
    boost: [f32; 5],
    unit_flags: u32,
    powerup_seconds: f32,
    powerdown_seconds: f32,
    engine_moment: f32,
    engine_max_rpm: f32,
}

const _: () = assert!(
    size_of::<FfiState>() == 48
        && size_of::<FfiControl>() == 188
        && size_of::<FfiWheelInput>() == 52
        && size_of::<FfiHoverInput>() == 52
        && size_of::<FfiDefinition>() == 200
);

extern "C" {
    fn h3_chopper_step(
        state: &mut FfiState,
        engine: &mut Engine,
        io: &mut FfiControl,
        def: &FfiDefinition,
        gears: *const [f32; 17],
        gear_count: i32,
        wheels: *const FfiWheelInput,
        wheel_count: i32,
        hovers: *const FfiHoverInput,
        hover_count: i32,
        world_ctx: *const c_void,
    );
}

struct WorldCtx<'a> {
    world: &'a CollisionMesh,
    scratch: &'a mut Vec<u32>,
}

#[no_mangle]
pub extern "C" fn h3_chopper_ray(
    world_ctx: *const c_void,
    start: &Vec3,
    vector: &Vec3,
    normal: &mut Vec3,
    fraction: &mut f32,
    flags: &mut u32,
) -> bool {
    let ctx = unsafe { &*(world_ctx as *const WorldCtx<'_>) };
    let len = vector.len();
    if len <= 1e-6 {
        return false;
    }
    let dir = *vector * (1.0 / len);
    let Some(hit) = ctx.world.raycast(*start, dir, len) else {
        return false;
    };
    *normal = hit.normal;
    *fraction = hit.t / len;
    *flags = if (ctx.world.tris[hit.tri_idx as usize].flags & 0x4000) != 0 {
        1 << 6
    } else {
        0
    };
    true
}

#[no_mangle]
pub extern "C" fn h3_chopper_sphere(
    world_ctx: *const c_void,
    center: &Vec3,
    radius: f32,
    minimum_k: f32,
    normal: &mut Vec3,
    distance: &mut f32,
    slip: &mut bool,
) -> bool {
    let ctx = unsafe { &mut *(world_ctx as *mut WorldCtx<'_>) };
    ctx.world.sphere_query(*center, radius, ctx.scratch);
    let mut nearest = radius * radius;
    let mut hit = None;
    for &index in ctx.scratch.iter() {
        let tri = &ctx.world.tris[index as usize];
        let offset = *center - closest_point_on_triangle(*center, tri.a, tri.b, tri.c);
        let d = offset.len_sq();
        if d > nearest {
            continue;
        }
        let n = if d > 1e-12 {
            offset * (1.0 / d.sqrt())
        } else {
            tri.normal
        };
        if n.z <= minimum_k {
            continue;
        }
        nearest = d;
        hit = Some((n, d.sqrt(), (tri.flags & 0x4000) != 0 && n.z < 1.0));
    }
    let Some((n, dist, is_slip)) = hit else {
        return false;
    };
    *normal = n;
    *distance = dist;
    *slip = is_slip;
    true
}

fn transform(basis: [Vec3; 3], v: Vec3) -> Vec3 {
    basis[0] * v.x + basis[1] * v.y + basis[2] * v.z
}

impl Vehicle {
    pub fn control_chopper(
        &mut self,
        d: &crate::vehicles::Definition,
        world: &CollisionMesh,
        input: Option<PlayerInput>,
        player: bool,
    ) {
        let Some(cd) = d.chopper.as_ref() else {
            return;
        };
        if !(2..=127).contains(&d.gears.len())
            || d.wheels.len() > 16
            || cd.anti_gravity_points.len() > 16
            || d.engine[0] <= 0.0
            || d.engine[1] <= 0.0
        {
            return;
        }

        let basis = axes(self.rot);
        let (com_local, mass, moments, q) = d.inertia;
        let (_, inverse_inertia) = local_tensors(mass, moments, q);
        let center_of_mass = self.pos + transform(basis, com_local);
        let powered = input.is_some();
        let i = input.unwrap_or_default();
        let throttle = if powered {
            Vec3::new(i.move_fwd, -i.move_right, 0.0).clamp_len(1.0)
        } else {
            Vec3::ZERO
        };
        let control_flags = if powered {
            (if i.held(BTN_JUMP) { 2 } else { 0 }) | (if i.held(BTN_BOOST) { 0x800 } else { 0 })
        } else {
            0
        };

        let mut wheels = Vec::with_capacity(d.wheels.len());
        for (idx, w) in d.wheels.iter().enumerate() {
            let node_pos = cd
                .friction_node_positions
                .get(idx)
                .copied()
                .unwrap_or(w.pos);
            let [fraction, limit, sliding, grip, threshold] = w.friction;
            wheels.push(FfiWheelInput {
                local_pos: w.pos,
                node_pos,
                flags: w.flags,
                radius: w.radius,
                fraction_of_total_mass: fraction,
                moving_friction_velocity_diff: limit,
                e_brake_moving_friction: sliding,
                e_brake_friction: grip,
                e_brake_moving_friction_vel_diff: threshold,
            });
        }

        let mut hovers = Vec::with_capacity(cd.anti_gravity_points.len());
        for ag in &cd.anti_gravity_points {
            hovers.push(FfiHoverInput {
                local_pos: ag.pos,
                node_pos: ag.node_pos,
                is_root_node: i32::from(ag.is_root_node),
                radius: ag.radius,
                height: ag.height,
                strength: ag.strength,
                damping: ag.damping,
                slope_k0: ag.slope[0],
                slope_k1: ag.slope[1],
            });
        }

        let ffi_def = FfiDefinition {
            steering: cd.steering_control,
            turning: cd.turning_control,
            params: [
                cd.maximum_turn_angle,
                cd.lateral_force_scale,
                cd.lateral_acceleration,
                cd.maximum_lateral_velocity,
                cd.lateral_acceleration_exponent,
                cd.lateral_slip_velocity,
                cd.lateral_slip_exponent,
                cd.forward_slip_velocity,
                cd.forward_slip_exponent,
                cd.minimum_radius_scale,
                cd.steering_response_rate,
                cd.wheel_acceleration,
                cd.damping,
            ],
            physics: cd.physics,
            rot_marker_pos: cd.rotation_marker.pos,
            rot_marker_rot: [
                cd.rotation_marker.forward,
                cd.rotation_marker.left,
                cd.rotation_marker.up,
            ],
            boost: d.boost_params,
            unit_flags: d.unit_flags,
            powerup_seconds: cd.powerup_seconds,
            powerdown_seconds: cd.powerdown_seconds,
            engine_moment: d.engine[0],
            engine_max_rpm: d.engine[1],
        };

        let mut control = FfiControl {
            pos: self.pos,
            basis,
            center_of_mass,
            inverse_inertia,
            facing: if powered {
                yaw_pitch_to_dir(i.yaw, i.pitch)
            } else {
                basis[0]
            },
            throttle,
            velocity: self.velocity,
            angular: self.angular,
            mass,
            gravity: GRAVITY,
            control_flags,
            driver: if powered { 0 } else { -1 },
            player: u32::from(player),
            contacts: 0,
            slipping: 0,
            hover_contacts: 0,
            braking: 0,
            boost_fraction: 0.0,
            commanded: 0,
        };

        let mut world_ctx = WorldCtx {
            world,
            scratch: &mut self.chopper.scratch,
        };
        let world_ptr = (&mut world_ctx as *mut WorldCtx<'_>) as *const c_void;
        unsafe {
            h3_chopper_step(
                &mut self.chopper.native,
                &mut self.engine,
                &mut control,
                &ffi_def,
                d.gears.as_ptr(),
                d.gears.len() as i32,
                wheels.as_ptr(),
                wheels.len() as i32,
                hovers.as_ptr(),
                hovers.len() as i32,
                world_ptr,
            );
        }

        self.velocity = control.velocity;
        self.angular = control.angular;
        self.gravity = if cd.physics[9] > 0.0 {
            cd.physics[9]
        } else {
            1.0
        };
        self.turn = self.chopper.native.wheel_position;
        self.drive.travel[0] += self.chopper.native.wheel_speed * DT;
        self.drive.travel[1] = self.drive.travel[0];
        self.drive.contacts = control.contacts;
        self.drive.slipping = control.slipping;
        self.drive.overlay = [
            self.chopper.native.steering_fraction,
            control.boost_fraction,
        ];
        self.braking = control.braking;
        self.boost = u32::from(control.boost_fraction > 0.0);
        self.commanded = control.commanded != 0;

        self.chopper.contacts = control.contacts;
        self.chopper.slipping = control.slipping;
        self.chopper.hover_contacts = control.hover_contacts;
        self.chopper.braking = control.braking != 0;
        self.chopper.boost_fraction = control.boost_fraction;
    }
}
