//! Bind the original alien fighter routines (`units/vehicle_type_alien_fighter.cpp`,
//! `units/vehicle_type_component.cpp`, `units/units.cpp`, `game/player_control.cpp`)
//! to our Havok body's local mass properties and the current unit input.
use serde::Deserialize;

use crate::{
    math::{yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput, BTN_BOOST, BTN_JUMP},
    vehicle_drive::orientation,
    vehicles::{axes, Definition, Vehicle},
};

#[derive(Clone, Debug, Deserialize)]
pub struct Controls {
    pub powered_seat: [f32; 2],
}

#[repr(C)]
#[derive(Debug)]
pub(crate) struct State {
    animation_id: u32,
    thrust: f32,
    forward: f32,
    turn: f32,
    vertical: f32,
    lift_scale: f32,
    trick: i8,
    counter: u8,
    _padding: [u8; 2],
    seat_power: [f32; 2],
    boost_time: f32,
    boost_decay_time: f32,
    flags: u32,
}

impl Default for State {
    fn default() -> Self {
        let mut state = Self {
            animation_id: 0,
            thrust: 0.0,
            forward: 0.0,
            turn: 0.0,
            vertical: 0.0,
            lift_scale: 0.0,
            trick: 0,
            counter: 0,
            _padding: [0; 2],
            seat_power: [0.0; 2],
            boost_time: 0.0,
            boost_decay_time: 0.0,
            flags: 0,
        };
        // units/vehicle_type_component.cpp::c_vehicle_type_component::reset (case 4)
        unsafe { h3_fighter_reset(&mut state) };
        state
    }
}

#[repr(C)]
struct Control {
    basis: [Vec3; 3],
    inertia: [Vec3; 3],
    inverse_inertia: [Vec3; 3],
    facing: Vec3,
    throttle: Vec3,
    velocity: Vec3,
    angular: Vec3,
    mass: f32,
    gravity: f32,
    fraction: f32,
    powered_seat: [f32; 2],
    flags: u32,
    driver: u32,
    player: u32,
    active: u32,
}
const _: () = assert!(
    size_of::<State>() == 48 && size_of::<Control>() == 192
);
#[no_mangle]
pub extern "C" fn h3_fmod(x: f64, y: f64) -> f64 {
    x % y
}

extern "C" {
    fn h3_fighter_reset(state: &mut State);
    fn h3_fighter(
        state: &mut State,
        control: &mut Control,
        params: &[f32; 25],
        flags: u32,
        boost: &[f32; 5],
    );
}

// The host stores the local eigensystem used by HP_Body_SetMassProperties.
// Recompose I and its inverse in object space. The source performs the
// rotation to world space, the torque computation and velocity integration.
pub(crate) fn local_tensors(mass: f32, moments: Vec3, q: [f32; 4]) -> ([Vec3; 3], [Vec3; 3]) {
    let mut tensor = [Vec3::ZERO; 3];
    let mut inverse = [Vec3::ZERO; 3];
    for (axis, moment) in [
        (Vec3::new(1., 0., 0.), moments.x),
        (Vec3::new(0., 1., 0.), moments.y),
        (Vec3::UP, moments.z),
    ] {
        let axis = orientation(q, axis);
        let m = moment * mass;
        for (i, x) in [axis.x, axis.y, axis.z].into_iter().enumerate() {
            tensor[i] += axis * (x * m);
            inverse[i] += axis * (x / m);
        }
    }
    (tensor, inverse)
}

impl Vehicle {
    pub(crate) fn control_fighter(
        &mut self,
        d: &Definition,
        input: Option<PlayerInput>,
        player: bool,
    ) {
        let Some(params) = d.fighter.as_ref() else {
            return;
        };
        let basis = axes(self.rot);
        let driven = input.is_some();
        let i = input.unwrap_or_default();
        let (_, mass, moments, q) = d.inertia;
        let (inertia, inverse_inertia) = local_tensors(mass, moments, q);
        let powered_seat = d
            .flight_controls
            .as_ref()
            .map(|c| c.powered_seat)
            .unwrap_or([0.0, 0.0]);
        let mut control = Control {
            basis,
            inertia,
            inverse_inertia,
            facing: if driven {
                yaw_pitch_to_dir(i.yaw, i.pitch)
            } else {
                basis[0]
            },
            throttle: Vec3::new(i.move_fwd, -i.move_right, 0.).clamp_len(1.),
            velocity: self.velocity,
            angular: self.angular,
            mass,
            gravity: self.gravity,
            fraction: 0.,
            powered_seat,
            flags: (if i.held(BTN_JUMP) { 2 } else { 0 })
                | (if i.held(BTN_BOOST) { 0x800 } else { 0 }),
            driver: driven as u32,
            player: player as u32,
            active: 0,
        };
        unsafe {
            h3_fighter(
                &mut self.flight,
                &mut control,
                params,
                d.unit_flags,
                &d.boost_params,
            );
        }
        self.velocity = control.velocity;
        self.angular = control.angular;
        self.gravity = control.gravity;
        self.commanded = control.active != 0;
        self.turn = self.flight.turn;
        self.engine.throttle = self.flight.seat_power[0];
        self.boost = (control.fraction > 0.) as u32;
        self.drive.overlay = [self.flight.thrust, control.fraction];
    }
}
