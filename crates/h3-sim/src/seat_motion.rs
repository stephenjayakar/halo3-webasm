//! Adapter for Halo 3's unit seat acceleration filter and powered seat kinetics
//! (`source/units/units.cpp`: `unit_seat_acceleration_update`, `unit_update_seats`;
//! `source/objects/objects.cpp`: `unit_compute_function_value`) plus the 9-float
//! per-vehicle animation channel bus consumed by `web/src/vehicle_rig.js` (`VEHICLE_CHANNEL`).
use serde::Deserialize;

use crate::{
    math::Vec3,
    vehicles::{axes, Vehicle},
};

pub const CHANNEL_STRIDE: usize = 9;
pub const CHANNEL_LIFT_LEFT_YAW: usize = 0;
pub const CHANNEL_LIFT_LEFT_PITCH: usize = 1;
pub const CHANNEL_LIFT_RIGHT_YAW: usize = 2;
pub const CHANNEL_LIFT_RIGHT_PITCH: usize = 3;
pub const CHANNEL_GEAR_POSITION: usize = 4;
pub const CHANNEL_SEAT_POWER: usize = 5;
pub const CHANNEL_ACCEL_FRONT_BACK: usize = 6;
pub const CHANNEL_ACCEL_LEFT_RIGHT: usize = 7;
pub const CHANNEL_ACCEL_UP_DOWN: usize = 8;

const UNIT_FLAG_ACCELERATION_STUN: u32 = 1 << 24;
const UNIT_FLAG_EXIT_VEHICLE_IMMEDIATE: u32 = 1 << 25;
const UNIT_FLAG_RESET_SEAT_ACCELERATION: u32 = 1 << 26;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Definition {
    #[serde(default)]
    pub acceleration_scales: [f32; 3],
    #[serde(default)]
    pub stun_threshold: f32,
    #[serde(default)]
    pub eject_threshold: f32,
    #[serde(default)]
    pub powered_seats: Vec<[f32; 2]>,
    #[serde(default)]
    pub unit_flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct NativeState {
    seat_acceleration: Vec3,
    seat_acceleration_history: [Vec3; 6],
    seat_acceleration_history_index: i16,
    _pad: i16,
    seat_acceleration_reset_time: i32,
    seat_power: [f32; 2],
    unit_flags: u32,
    seat_acceleration_mask: i8,
    _pad2: [u8; 3],
}

impl Default for NativeState {
    fn default() -> Self {
        Self {
            seat_acceleration: Vec3::ZERO,
            seat_acceleration_history: [Vec3::ZERO; 6],
            seat_acceleration_history_index: 0,
            _pad: 0,
            seat_acceleration_reset_time: -1,
            seat_power: [0.0; 2],
            unit_flags: UNIT_FLAG_RESET_SEAT_ACCELERATION,
            seat_acceleration_mask: 0,
            _pad2: [0; 3],
        }
    }
}

#[repr(C)]
struct NativeDef {
    acceleration: [f32; 5],
    powered_seats: [[f32; 2]; 2],
    powered_seat_count: i32,
    unit_flags: u32,
}

#[repr(C)]
struct NativeInput {
    position: Vec3,
    forward: Vec3,
    up: Vec3,
    tick: i32,
    driver: u8,
    gunner: u8,
    dead: u8,
    _pad: u8,
}

const _: () = assert!(
    size_of::<NativeState>() == 108
        && size_of::<NativeDef>() == 44
        && size_of::<NativeInput>() == 44
);

extern "C" {
    fn h3_seat_motion_step(state: &mut NativeState, def: &NativeDef, io: &NativeInput);
}

#[derive(Clone, Debug, Default)]
pub struct State {
    native: NativeState,
    previous: [f32; CHANNEL_STRIDE],
    current: [f32; CHANNEL_STRIDE],
    sampled: bool,
}

impl State {
    pub fn step(
        &mut self,
        def: &Definition,
        position: Vec3,
        forward: Vec3,
        up: Vec3,
        driver: bool,
        gunner: bool,
        dead: bool,
        tick: u32,
    ) {
        let mut powered = [[0.0f32; 2]; 2];
        let count = def.powered_seats.len().min(powered.len());
        powered[..count].copy_from_slice(&def.powered_seats[..count]);
        let native_def = NativeDef {
            acceleration: [
                def.acceleration_scales[0],
                def.acceleration_scales[1],
                def.acceleration_scales[2],
                def.stun_threshold,
                def.eject_threshold,
            ],
            powered_seats: powered,
            powered_seat_count: count as i32,
            unit_flags: def.unit_flags,
        };
        let io = NativeInput {
            position,
            forward,
            up,
            tick: tick as i32,
            driver: driver as u8,
            gunner: gunner as u8,
            dead: dead as u8,
            _pad: 0,
        };
        unsafe { h3_seat_motion_step(&mut self.native, &native_def, &io) };
    }

    pub fn seat_acceleration(&self) -> Vec3 {
        self.native.seat_acceleration
    }

    pub fn driver_seat_power(&self) -> f32 {
        if (self.native.seat_acceleration_mask & 1) != 0 {
            self.native.seat_power[0]
        } else {
            0.0
        }
    }

    pub fn gunner_seat_power(&self) -> f32 {
        if (self.native.seat_acceleration_mask & 2) != 0 {
            self.native.seat_power[1]
        } else {
            0.0
        }
    }

    pub fn acceleration_stunned(&self) -> bool {
        (self.native.unit_flags & UNIT_FLAG_ACCELERATION_STUN) != 0
    }

    pub fn exit_vehicle_immediate(&self) -> bool {
        (self.native.unit_flags & UNIT_FLAG_EXIT_VEHICLE_IMMEDIATE) != 0
    }

    pub fn reset_acceleration(&mut self) {
        self.native.unit_flags |= UNIT_FLAG_RESET_SEAT_ACCELERATION;
        self.native.seat_acceleration = Vec3::ZERO;
    }

    pub fn record_channels(&mut self, channels: [f32; CHANNEL_STRIDE]) {
        if self.sampled {
            self.previous = self.current;
        } else {
            self.previous = channels;
            self.sampled = true;
        }
        self.current = channels;
    }

    pub fn sample_channels(&self, alpha: f32) -> [f32; CHANNEL_STRIDE] {
        let t = alpha.clamp(0.0, 1.0);
        let p = &self.previous;
        let n = &self.current;
        let mut out = [0.0f32; CHANNEL_STRIDE];
        for i in 0..CHANNEL_STRIDE {
            out[i] = p[i] + (n[i] - p[i]) * t;
        }
        // Forward wrap-interpolation across 1 -> 0 for monotonically advancing
        // modular gear/fan phases (vtol.lift and alien_scout.gear_position).
        let wrap = |x: f32| {
            let r = x.rem_euclid(1.0);
            if r >= 1.0 {
                0.0
            } else {
                r
            }
        };
        let prev_gear = wrap(p[CHANNEL_GEAR_POSITION]);
        let next_gear = wrap(n[CHANNEL_GEAR_POSITION]);
        let delta = if next_gear >= prev_gear {
            next_gear - prev_gear
        } else {
            next_gear + 1.0 - prev_gear
        };
        out[CHANNEL_GEAR_POSITION] = wrap(prev_gear + delta * t);
        out
    }
}

impl Vehicle {
    pub fn update_seat_motion(&mut self, d: &crate::vehicles::Definition, driver: bool, tick: u32) {
        let basis = axes(self.rot);
        let gunner = d
            .seats
            .iter()
            .zip(&self.occupants)
            .any(|(seat, occupant)| seat.gunner && !seat.driver && occupant.is_some());
        let dead = self.health <= 0.0 || self.inactive != 0;
        self.seat_motion.step(
            &d.seat_motion,
            self.pos,
            basis[0],
            basis[2],
            driver,
            gunner,
            dead,
            tick,
        );
        let channels = self.collect_channels(d);
        self.seat_motion.record_channels(channels);
    }

    pub fn render_channels(
        &self,
        _d: &crate::vehicles::Definition,
        alpha: f32,
    ) -> [f32; CHANNEL_STRIDE] {
        self.seat_motion.sample_channels(alpha)
    }

    fn collect_channels(&self, d: &crate::vehicles::Definition) -> [f32; CHANNEL_STRIDE] {
        let (lift_left_yaw, lift_left_pitch, lift_right_yaw, lift_right_pitch, gear_position) =
            match d.kind.as_str() {
                "vtol" => (
                    self.vtol.left_angles2[0],
                    self.vtol.left_angles2[1],
                    self.vtol.right_angles2[0],
                    self.vtol.right_angles2[1],
                    self.vtol.lift,
                ),
                "alien_scout" => (0.0, 0.0, 0.0, 0.0, self.scout.gear_position),
                _ => (0.0, 0.0, 0.0, 0.0, 0.0),
            };
        let seat_power = self.seat_motion.driver_seat_power();
        let accel = self.seat_motion.seat_acceleration();
        [
            lift_left_yaw,
            lift_left_pitch,
            lift_right_yaw,
            lift_right_pitch,
            gear_position,
            seat_power,
            accel.x,
            accel.y,
            accel.z,
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        clock::DT,
        data::{Placement, SandboxData},
        sandbox::CompiledSandbox,
        vehicles::Definition as VehicleDef,
    };

    fn packs() -> SandboxData {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
        let data = std::fs::read(root.join("sandbox_data.json")).unwrap();
        let models = std::fs::read(root.join("models_manifest.json")).unwrap();
        SandboxData::parse(&data, &models).unwrap()
    }

    fn make_vehicle(kind: &str, sm: Definition) -> (Vehicle, VehicleDef) {
        let data = packs();
        let sandbox = CompiledSandbox::compile(&data).unwrap();
        let mut def = data
            .vehicle_defs
            .into_iter()
            .find(|def| def.kind == kind)
            .unwrap();
        def.seat_motion = sm;
        let place = Placement {
            id: def.id.clone(),
            position: Vec3::ZERO,
            rotation: Vec3::ZERO,
            scale: 1.0,
            respawn: 0,
            spawn_flags: 0,
            team: -1,
            fields: Vec::new(),
            extra: Default::default(),
        };
        let vehicle = Vehicle::new(1, 0, &place, &def, &sandbox);
        (vehicle, def)
    }
    #[test]
    fn stationary_spawn_nonzero_origin_has_zero_acceleration() {
        let hornet = Definition {
            acceleration_scales: [1.0 / 7.5, 1.0 / 7.5, 1.0 / 4.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[1.0, 0.1]],
            unit_flags: 0,
        };
        let (mut v, d) = make_vehicle("vtol", hornet);
        v.pos = Vec3::new(123.4, -567.8, 42.25);
        v.rot = Vec3::new(0.7, -0.2, 0.15);
        for tick in 0..20 {
            v.update_seat_motion(&d, false, tick);
            let ch = v.render_channels(&d, 1.0);
            assert_eq!(ch[CHANNEL_ACCEL_FRONT_BACK], 0.0);
            assert_eq!(ch[CHANNEL_ACCEL_LEFT_RIGHT], 0.0);
            assert_eq!(ch[CHANNEL_ACCEL_UP_DOWN], 0.0);
        }
    }

    #[test]
    fn impulse_response_matches_exact_second_difference_and_iir() {
        // Hornet scales: forward=1/7.5, side=1/7.5, up=1/4.0.
        let sm = Definition {
            acceleration_scales: [1.0 / 7.5, 1.0 / 7.5, 1.0 / 4.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[1.0, 0.1]],
            unit_flags: 0,
        };
        // Test rotated chassis (yaw=0.6, pitch=0.25, roll=-0.3) so basis projection is exercised.
        let rot = Vec3::new(0.6, 0.25, -0.3);
        let [fwd, left, up] = axes(rot);

        for (axis_idx, dir, scale) in [
            (0, fwd, 1.0 / 7.5),
            (1, left, 1.0 / 7.5),
            (2, up, 1.0 / 4.0),
        ] {
            let (mut v, d) = make_vehicle("vtol", sm.clone());
            v.pos = Vec3::new(10.0, -5.0, 2.0);
            v.rot = rot;
            // Prime history at rest.
            for tick in 0..8 {
                v.update_seat_motion(&d, true, tick);
            }
            // Step velocity impulse dv = 0.25 WU/s starting at tick 8.
            let dv = 0.25_f32;
            let period = DT * 3.0;
            let inv_p2 = (1.0 / period) * (1.0 / period);
            // Discrete central difference kernel for constant velocity starting at k=0:
            // x(k) = (k+1)*dv*dt, old=0 for k<6, middle=0 for k<3 else (k-2)*dv*dt.
            let kernel = [1.0_f32, 2.0, 3.0, 2.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0];
            let mut expected_smooth = 0.0_f32;
            for (k, &weight) in kernel.iter().enumerate() {
                v.pos = v.pos + dir * (dv * DT);
                v.update_seat_motion(&d, true, 8 + k as u32);
                let raw_a = weight * dv * DT * inv_p2;
                let pinned = (raw_a * scale).clamp(-1.0, 1.0);
                expected_smooth += (pinned - expected_smooth) * 0.2;
                let ch = v.render_channels(&d, 1.0);
                for slot in 0..3 {
                    let want = if slot == axis_idx {
                        expected_smooth
                    } else {
                        0.0
                    };
                    assert!(
                        (ch[CHANNEL_ACCEL_FRONT_BACK + slot] - want).abs() < 1e-5,
                        "axis={axis_idx} k={k} slot={slot}: got={} want={want}",
                        ch[CHANNEL_ACCEL_FRONT_BACK + slot]
                    );
                }
            }
        }
    }

    #[test]
    fn steady_constant_acceleration_converges_and_clamps() {
        // Warthog: range=(3.0, 3.0, 1.5) -> scales=(1/3, 1/3, 2/3).
        let warthog = Definition {
            acceleration_scales: [1.0 / 3.0, 1.0 / 3.0, 1.0 / 1.5],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[0.25, 0.5]],
            unit_flags: 0,
        };
        let (mut v, d) = make_vehicle("human_jeep", warthog);
        // Apply constant world acceleration: forward=1.5 (target +0.5), left=-0.75 (target -0.25), up=3.0 (clamps to +1.0).
        let a = Vec3::new(1.5, -0.75, 3.0);
        for tick in 0..80 {
            let t = tick as f32 * DT;
            v.pos = a * (0.5 * t * t);
            v.update_seat_motion(&d, true, tick);
        }
        let ch = v.render_channels(&d, 1.0);
        assert!(
            (ch[CHANNEL_ACCEL_FRONT_BACK] - 0.5).abs() < 1e-4,
            "got {}",
            ch[CHANNEL_ACCEL_FRONT_BACK]
        );
        assert!(
            (ch[CHANNEL_ACCEL_LEFT_RIGHT] - (-0.25)).abs() < 1e-4,
            "got {}",
            ch[CHANNEL_ACCEL_LEFT_RIGHT]
        );
        assert!(
            (ch[CHANNEL_ACCEL_UP_DOWN] - 1.0).abs() < 1e-4,
            "got {}",
            ch[CHANNEL_ACCEL_UP_DOWN]
        );
    }

    #[test]
    fn driver_seat_power_kinetics_shade_vtol_scout_turrets() {
        // Shade turret: powerup=0.4s (12 ticks), powerdown=0.4s (12 ticks).
        let shade = Definition {
            acceleration_scales: [1.0 / 4.5, 1.0 / 4.5, 1.0 / 6.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[0.4, 0.4]],
            unit_flags: 0x2000_0001,
        };
        let (mut v, d) = make_vehicle("turret", shade);
        for tick in 1..=12 {
            v.update_seat_motion(&d, true, tick);
            let expected = (tick as f32 / 12.0).min(1.0);
            let got = v.render_channels(&d, 1.0)[CHANNEL_SEAT_POWER];
            assert!(
                (got - expected).abs() < 1e-5,
                "shade up tick={tick}: got={got} want={expected}"
            );
        }
        // Interpolation at alpha=0.5 between tick 12 (1.0) and tick 13 (11/12) during powerdown:
        v.update_seat_motion(&d, false, 13);
        let mid = v.render_channels(&d, 0.5)[CHANNEL_SEAT_POWER];
        let want_mid = 1.0 + ((11.0 / 12.0) - 1.0) * 0.5;
        assert!(
            (mid - want_mid).abs() < 1e-5,
            "shade interp got={mid} want={want_mid}"
        );
        for tick in 14..=24 {
            v.update_seat_motion(&d, false, tick);
        }
        assert_eq!(v.render_channels(&d, 1.0)[CHANNEL_SEAT_POWER], 0.0);

        // Dead Shade powers down even if driver=true and decays acceleration by 0.8/tick.
        for tick in 25..=36 {
            v.update_seat_motion(&d, true, tick);
        }
        assert!((v.render_channels(&d, 1.0)[CHANNEL_SEAT_POWER] - 1.0).abs() < 1e-6);
        v.health = 0.0;
        v.update_seat_motion(&d, true, 37);
        assert!((v.render_channels(&d, 1.0)[CHANNEL_SEAT_POWER] - 11.0 / 12.0).abs() < 1e-5);

        // Hornet (1.0s = 30 ticks): tick 15 == 0.5, tick 30 == 1.0.
        let hornet = Definition {
            acceleration_scales: [1.0 / 7.5, 1.0 / 7.5, 1.0 / 4.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[1.0, 0.1]],
            unit_flags: 0,
        };
        let (mut h, hd) = make_vehicle("vtol", hornet);
        for tick in 1..=15 {
            h.update_seat_motion(&hd, true, tick);
        }
        assert!((h.render_channels(&hd, 1.0)[CHANNEL_SEAT_POWER] - 0.5).abs() < 1e-5);
        for tick in 16..=30 {
            h.update_seat_motion(&hd, true, tick);
        }
        assert!((h.render_channels(&hd, 1.0)[CHANNEL_SEAT_POWER] - 1.0).abs() < 1e-6);

        // Machinegun turret (powered_seats = []): driver_seat_power stays strictly 0.0.
        let mg = Definition {
            acceleration_scales: [0.0, 0.0, 0.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![],
            unit_flags: 0x0008_0000,
        };
        let (mut m, md) = make_vehicle("turret", mg);
        for tick in 1..=10 {
            m.update_seat_motion(&md, true, tick);
            assert_eq!(m.render_channels(&md, 1.0)[CHANNEL_SEAT_POWER], 0.0);
        }
    }

    #[test]
    fn render_channels_vtol_and_scout_wrap_gear_across_one_to_zero() {
        let hornet = Definition {
            acceleration_scales: [1.0 / 7.5, 1.0 / 7.5, 1.0 / 4.0],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[1.0, 0.1]],
            unit_flags: 0,
        };
        let (mut v, d) = make_vehicle("vtol", hornet);

        // Tick 0: set lift angles and gear_position = 0.95.
        v.vtol.left_angles2 = [0.2, -0.4];
        v.vtol.right_angles2 = [-0.2, 0.4];
        v.vtol.lift = 0.95;
        v.update_seat_motion(&d, true, 0);

        // Tick 1: wrap gear_position across 1 -> 0 to 0.05 (+0.10 advance).
        v.vtol.left_angles2 = [0.6, 0.0];
        v.vtol.right_angles2 = [-0.6, 0.0];
        v.vtol.lift = 0.05;
        v.update_seat_motion(&d, true, 1);

        let mid = v.render_channels(&d, 0.5);
        assert!((mid[CHANNEL_LIFT_LEFT_YAW] - 0.4).abs() < 1e-6);
        assert!((mid[CHANNEL_LIFT_LEFT_PITCH] - (-0.2)).abs() < 1e-6);
        assert!((mid[CHANNEL_LIFT_RIGHT_YAW] - (-0.4)).abs() < 1e-6);
        assert!((mid[CHANNEL_LIFT_RIGHT_PITCH] - 0.2).abs() < 1e-6);
        // 0.95 -> 0.05 at alpha=0.5 wraps forward through 1.0 -> 0.0 (NOT backward through 0.5!).
        assert!(
            mid[CHANNEL_GEAR_POSITION].abs() < 1e-5,
            "got {}",
            mid[CHANNEL_GEAR_POSITION]
        );
        let q1 = v.render_channels(&d, 0.25)[CHANNEL_GEAR_POSITION];
        let q3 = v.render_channels(&d, 0.75)[CHANNEL_GEAR_POSITION];
        assert!((q1 - 0.975).abs() < 1e-5, "q1={q1}");
        assert!((q3 - 0.025).abs() < 1e-5, "q3={q3}");

        // Hornet max prop speed (27 rev/s = 0.90 rev/tick): 0.20 -> 0.10 wraps forward by +0.90!
        v.vtol.lift = 0.20;
        v.update_seat_motion(&d, true, 2);
        v.vtol.lift = 0.10;
        v.update_seat_motion(&d, true, 3);
        let fast_mid = v.render_channels(&d, 0.5)[CHANNEL_GEAR_POSITION];
        assert!((fast_mid - 0.65).abs() < 1e-5, "fast_mid={fast_mid}");

        // Alien Scout (Mauler/Wraith): slot 4 reads scout.gear_position, slots 0..3 stay 0.
        let mauler = Definition {
            acceleration_scales: [1.0 / 9.0; 3],
            stun_threshold: 0.0,
            eject_threshold: 0.0,
            powered_seats: vec![[2.0, 1.0]],
            unit_flags: 0,
        };
        let (mut s, sd) = make_vehicle("alien_scout", mauler);
        s.scout.gear_position = 0.98;
        s.update_seat_motion(&sd, true, 0);
        s.scout.gear_position = 0.04;
        s.update_seat_motion(&sd, true, 1);
        let smid = s.render_channels(&sd, 0.5);
        assert_eq!(&smid[0..4], &[0.0, 0.0, 0.0, 0.0]);
        assert!(
            (smid[CHANNEL_GEAR_POSITION] - 0.01).abs() < 1e-5,
            "smid={}",
            smid[CHANNEL_GEAR_POSITION]
        );
    }

    #[test]
    fn stun_threshold_and_reset_acceleration() {
        let def = Definition {
            acceleration_scales: [1.0, 1.0, 1.0],
            stun_threshold: 0.5,
            eject_threshold: 0.0,
            powered_seats: vec![],
            unit_flags: 0,
        };
        let mut state = State::default();
        let fwd = Vec3::new(1.0, 0.0, 0.0);
        let up = Vec3::new(0.0, 0.0, 1.0);
        state.step(&def, Vec3::ZERO, fwd, up, false, false, false, 0);
        assert!(!state.acceleration_stunned());
        // Instant displacement of 0.1 WU -> a = 0.1 / 0.01 = 10.0 > stun_threshold 0.5.
        state.step(
            &def,
            Vec3::new(0.1, 0.0, 0.0),
            fwd,
            up,
            false,
            false,
            false,
            1,
        );
        assert!(state.acceleration_stunned());
        assert!(state.seat_acceleration().x > 0.19);
        state.reset_acceleration();
        assert_eq!(state.seat_acceleration(), Vec3::ZERO);
        state.step(
            &def,
            Vec3::new(0.1, 0.0, 0.0),
            fwd,
            up,
            false,
            false,
            false,
            2,
        );
        assert!(!state.acceleration_stunned());
        assert_eq!(state.seat_acceleration(), Vec3::ZERO);
    }

    #[test]
    fn deserialize_all_23_extracted_vehicle_definitions() {
        let map: std::collections::BTreeMap<_, _> = packs()
            .vehicle_defs
            .into_iter()
            .map(|d| (d.id, d.seat_motion))
            .collect();
        assert_eq!(map.len(), 23);
        assert_eq!(map["shade"].powered_seats.len(), 1);
        assert!((map["shade"].powered_seats[0][0] - 0.4).abs() < 1e-6);
        assert!((map["hornet"].acceleration_scales[0] - 1.0 / 7.5).abs() < 1e-6);
        assert!((map["hornet"].acceleration_scales[2] - 0.25).abs() < 1e-6);
        assert!(map["machinegun_turret"].powered_seats.is_empty());
        assert!(map["plasma_cannon"].powered_seats.is_empty());
    }
}
