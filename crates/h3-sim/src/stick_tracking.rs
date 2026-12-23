//! Adapter for Halo 3's analog gamepad look-magnetism angular tracking pipeline:
//! - `source/game/aim_assist.cpp` (`aim_assist_compute_control`, `aim_assist_compute`,
//!   `unit_get_aim_assist_parameters`, `unit_ignore_object_index_get`,
//!   `aim_assist_object_should_be_aimed_at`, `aim_assist_teamless_vehicle_should_be_aimed_at`,
//!   `aim_assist_teamless_vehicle_has_passenger`, `aim_assist_compute_targets_from_object`,
//!   `aim_assist_compute_target_from_model`, `pill_compute_autoaim_target`,
//!   `sphere_compute_autoaim_target`, `aim_assist_evaluate_target`, `compare_targets`,
//!   `aim_assist_object_get_translational_velocity`, `aim_assist_get_target_position`)
//! - `source/units/units.cpp` (`unit_get_aiming_unit_index`)
//! - `source/items/weapons.cpp` (`weapon_is_melee_only`, `weapon_get_zoom_magnification`,
//!   `weapon_is_tracking`, `weapon_has_infinite_ammo`, `weapon_can_be_fired`)
//! - `source/math/real_math.cpp`, `source/items/projectiles.cpp`
//!   (`sphere_intersects_cone3d`, `vector_intersect_plane3d`)
//!
//! Computes `(aim_assist_yaw, aim_assist_pitch, aim_assist_scale)` for
//! `player_look::FrameInput`, preserving Halo 3's PC mouse bypass in
//! `source/game/player_control.cpp:1213-1215` (`!raw_look && !port_input_mouse_aiming`)
//! and `port/sdk/input/keyboard_mouse.c:414-419` (500 ms mouse-motion window).
//!
//! Explicit boundary assumptions (browser simulation vs Xbox 360 / MCC engine):
//! 1. Early-mover local physics platforms and moving ground rigid-body supports are
//!    absent on Guardian/Valhalla (matching `player_look.cpp.in`), so inherited
//!    platform velocity is zero.
//! 2. `aim_assist_clear_line_of_sight` queries the world BVH (`CollisionMesh::has_los`,
//!    surface query bit 8); melee-only Havok dynamic-object ray tests fall back to the
//!    same world BVH.
//! 3. Model target markers use the simulation bind-pose / crouch-scaled transform
//!    (matching `targeting.rs`), since WebGL skinning runs on the renderer side.
//! 4. `INCONSEQUENTIAL_TARGET_SCALE` (`0.35`) comes from `globals/globals.globals`
//!    (`player control[0].inconsequential target scale`) and `BIPED_BOUNDING_RADIUS`
//!    (`0.44`) comes from `mp_masterchief.biped` (`unit.object.bounding radius`).

use std::ffi::c_void;
use std::mem::size_of;

use crate::{
    bvh::CollisionMesh,
    clock::TICK_HZ,
    game::Simulation,
    math::{yaw_pitch_to_dir, Vec3},
    sandbox::WeaponDef,
    vehicles::rotate,
    weapons::WeaponInstance,
};

/// `globals/globals.globals`: `player control[0].inconsequential target scale`.
pub const INCONSEQUENTIAL_TARGET_SCALE: f32 = 0.35;

/// `mp_masterchief.biped`: `unit.object.bounding radius`.
pub const BIPED_BOUNDING_RADIUS: f32 = 0.44;

/// Weapon aim-assist / trigger / magazine snapshot (`weapon_definition` + `weapon_datum`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct WeaponInput {
    pub flags: u32,
    pub secondary_flags: u32,
    pub autoaim_angle: f32,
    pub autoaim_range: f32,
    pub autoaim_falloff_range: f32,
    pub magnetism_angle: f32,
    pub magnetism_range: f32,
    pub magnetism_falloff_range: f32,
    pub deviation_angle: f32,
    pub zoom_magnification_min: f32,
    pub zoom_magnification_max: f32,
    pub age: f32,
    pub zoom_level_count: i32,
    pub tracking_type: i32,
    pub trigger_behavior: i32,
    pub trigger_state: i32,
    pub has_magazine: i32,
    pub rounds_loaded_max: i32,
    pub rounds_loaded: i32,
    pub rounds_inventory: i32,
    pub present: u8,
    pub infinite_ammo_trait: u8,
    pub _pad: [u8; 2],
}

impl WeaponInput {
    pub fn none() -> Self {
        Self {
            zoom_magnification_min: 1.0,
            zoom_magnification_max: 1.0,
            trigger_behavior: -1,
            ..Self::default()
        }
    }

    pub fn from_sim(def: &WeaponDef, inst: &WeaponInstance) -> Self {
        let charged = def.tracking_type == 2
            && inst.charging
            && def.triggers.first().is_some_and(|t| {
                t.behavior == 2 && inst.charge_ticks >= (t.charging_time * TICK_HZ).round() as u16
            });
        let trigger_state = if charged {
            2
        } else if inst.lock_target.is_some() {
            6
        } else {
            0
        };
        let (has_magazine, rounds_loaded_max) = def
            .magazines
            .first()
            .filter(|m| m.loaded_max > 0)
            .map_or((0, 0), |m| (1, m.loaded_max));
        Self {
            flags: def.flags,
            secondary_flags: def.aim_assist.secondary_flags,
            autoaim_angle: def.aim_assist.autoaim_angle,
            autoaim_range: def.aim_assist.autoaim_range,
            autoaim_falloff_range: def.aim_assist.autoaim_falloff_range,
            magnetism_angle: def.aim_assist.magnetism_angle,
            magnetism_range: def.aim_assist.magnetism_range,
            magnetism_falloff_range: def.aim_assist.magnetism_falloff_range,
            deviation_angle: def.aim_assist.deviation_angle,
            zoom_magnification_min: def.zoom_range[0],
            zoom_magnification_max: def.zoom_range[1],
            age: inst.age,
            zoom_level_count: i32::from(def.zoom_levels),
            tracking_type: i32::from(def.tracking_type),
            trigger_behavior: def.triggers.first().map_or(-1, |t| i32::from(t.behavior)),
            trigger_state,
            has_magazine,
            rounds_loaded_max,
            rounds_loaded: inst.mag_loaded,
            rounds_inventory: inst.reserve,
            present: 1,
            infinite_ammo_trait: 0,
            _pad: [0; 2],
        }
    }
}

/// Local shooter camera, aim ray, velocity, ground plane, and seat snapshot.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ShooterInput {
    pub camera_position: Vec3,
    pub aiming_vector: Vec3,
    pub origin: Vec3,
    pub aiming_origin: Vec3,
    pub velocity: Vec3,
    pub ground_plane: Vec3,
    pub inconsequential_target_scale: f32,
    pub team: i32,
    pub shooter_unit_id: i32,
    pub parent_vehicle_id: i32,
    pub seat_flags: u32,
    pub vehicle_flags: u32,
    pub zoom_level: i16,
    pub multiplayer: u8,
    pub grounded: u8,
    pub seated: u8,
    pub using_vehicle_weapon: u8,
    pub _pad: [u8; 2],
}

impl Default for ShooterInput {
    fn default() -> Self {
        Self {
            camera_position: Vec3::ZERO,
            aiming_vector: Vec3::new(1.0, 0.0, 0.0),
            origin: Vec3::ZERO,
            aiming_origin: Vec3::ZERO,
            velocity: Vec3::ZERO,
            ground_plane: Vec3::UP,
            inconsequential_target_scale: INCONSEQUENTIAL_TARGET_SCALE,
            team: -1,
            shooter_unit_id: 0,
            parent_vehicle_id: -1,
            seat_flags: 0,
            vehicle_flags: 0,
            zoom_level: -1,
            multiplayer: 1,
            grounded: 1,
            seated: 0,
            using_vehicle_weapon: 0,
            _pad: [0; 2],
        }
    }
}

/// One candidate biped (`object_type == 0`) or vehicle (`object_type == 1`).
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct TargetObject {
    pub origin: Vec3,
    pub bounding_center: Vec3,
    pub bounding_radius: f32,
    pub velocity: Vec3,
    pub ground_plane: Vec3,
    pub active_camouflage: f32,
    pub object_id: i32,
    pub parent_index: i32,
    pub team: i32,
    pub object_flags: u32,
    pub damage_flags: u32,
    pub unit_flags: u32,
    pub vehicle_flags: u32,
    pub model_flags: u32,
    pub seat_flags: u32,
    pub seat_index: i32,
    pub target_start: i32,
    pub target_count: i32,
    pub object_type: u8,
    pub grounded: u8,
    pub hidden: u8,
    pub _pad: u8,
}

impl Default for TargetObject {
    fn default() -> Self {
        Self {
            origin: Vec3::ZERO,
            bounding_center: Vec3::ZERO,
            bounding_radius: BIPED_BOUNDING_RADIUS,
            velocity: Vec3::ZERO,
            ground_plane: Vec3::UP,
            active_camouflage: 0.0,
            object_id: -1,
            parent_index: -1,
            team: -1,
            object_flags: 0,
            damage_flags: 0,
            unit_flags: 0,
            vehicle_flags: 0,
            model_flags: 0,
            seat_flags: 0,
            seat_index: -1,
            target_start: 0,
            target_count: 0,
            object_type: 0,
            grounded: 1,
            hidden: 0,
            _pad: 0,
        }
    }
}

/// One evaluated `s_model_target` (sphere when `has_second == 0`, capsule pill when `1`).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct TargetMarker {
    pub point_a: Vec3,
    pub point_b: Vec3,
    pub forward: Vec3,
    pub radius: f32,
    pub cone_angle: f32,
    pub targeting_relevance: f32,
    pub damage_modifier: f32,
    pub model_target_index: i32,
    pub flags: u32,
    pub has_second: u8,
    pub _pad: [u8; 3],
}

/// Output of `source/game/aim_assist.cpp::aim_assist_compute_control`.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct TrackingResult {
    pub yaw: f32,
    pub pitch: f32,
    pub scale: f32,
    pub primary_autoaim_level: f32,
    pub secondary_autoaim_level: f32,
    pub lead_vector: Vec3,
    pub target_object_id: i32,
    pub model_target_index: i32,
    pub targeting_flags: u32,
    pub target_friendly: u8,
    pub _pad: [u8; 3],
}

impl Default for TrackingResult {
    fn default() -> Self {
        Self {
            yaw: 0.0,
            pitch: 0.0,
            scale: 0.0,
            primary_autoaim_level: 0.0,
            secondary_autoaim_level: 0.0,
            lead_vector: Vec3::ZERO,
            target_object_id: -1,
            model_target_index: -1,
            targeting_flags: 0,
            target_friendly: 0,
            _pad: [0; 3],
        }
    }
}

const _: () = assert!(
    size_of::<WeaponInput>() == 84
        && size_of::<ShooterInput>() == 104
        && size_of::<TargetObject>() == 108
        && size_of::<TargetMarker>() == 64
        && size_of::<TrackingResult>() == 48
);

extern "C" {
    fn h3_stick_tracking_shot(
        shooter: *const ShooterInput,
        primary_weapon: *const WeaponInput,
        secondary_weapon: *const WeaponInput,
        objects: *const TargetObject,
        object_count: i32,
        markers: *const TargetMarker,
        marker_count: i32,
        world_los_ctx: *const c_void,
        out: *mut TrackingResult,
        shot: *mut crate::turret_aim::Shot,
    );
}

#[no_mangle]
unsafe extern "C" fn h3_stick_tracking_los(
    world: *const c_void,
    from: *const Vec3,
    to: *const Vec3,
    _melee_only: u8,
) -> u8 {
    if world.is_null() {
        return 1;
    }
    let mesh = unsafe { &*world.cast::<CollisionMesh>() };
    u8::from(mesh.has_los(unsafe { *from }, unsafe { *to }))
}

/// Execute `source/game/aim_assist.cpp::aim_assist_compute_control` directly.
pub fn compute(
    shooter: &ShooterInput,
    primary_weapon: Option<&WeaponInput>,
    secondary_weapon: Option<&WeaponInput>,
    objects: &[TargetObject],
    markers: &[TargetMarker],
    world: Option<&CollisionMesh>,
) -> TrackingResult {
    track(
        shooter,
        primary_weapon,
        secondary_weapon,
        objects,
        markers,
        world,
        None,
    )
}

fn track(
    shooter: &ShooterInput,
    primary_weapon: Option<&WeaponInput>,
    secondary_weapon: Option<&WeaponInput>,
    objects: &[TargetObject],
    markers: &[TargetMarker],
    world: Option<&CollisionMesh>,
    shot: Option<&mut crate::turret_aim::Shot>,
) -> TrackingResult {
    let mut out = TrackingResult::default();
    unsafe {
        h3_stick_tracking_shot(
            shooter,
            primary_weapon.map_or(std::ptr::null(), std::ptr::from_ref),
            secondary_weapon.map_or(std::ptr::null(), std::ptr::from_ref),
            objects.as_ptr(),
            objects.len() as i32,
            markers.as_ptr(),
            markers.len() as i32,
            world.map_or(std::ptr::null(), |w| std::ptr::from_ref(w).cast()),
            &mut out,
            shot.map_or(std::ptr::null_mut(), std::ptr::from_mut),
        );
    }
    out
}

impl Simulation {
    /// Compute Halo 3's `aim_assist_compute_control` angular tracking `(yaw, pitch, scale)`
    /// for the local player at the supplied controller facing `(yaw, pitch)` and `zoom_level`.
    pub fn compute_stick_tracking(&self, yaw: f32, pitch: f32, zoom_level: i16) -> TrackingResult {
        self.compute_tracking_for(self.local, yaw, pitch, zoom_level, None)
    }

    /// Same player, facing and tick-local markers on both ends of a
    /// synchronous game. No local observer state is read.
    pub(crate) fn compute_tracking_for(
        &self,
        ui: usize,
        yaw: f32,
        pitch: f32,
        zoom_level: i16,
        shot: Option<&mut crate::turret_aim::Shot>,
    ) -> TrackingResult {
        let Some(u0) = self.units.get(ui).filter(|u| u.alive) else {
            return TrackingResult::default();
        };
        let biped = &self.sandbox.biped;
        let aiming_vector = yaw_pitch_to_dir(yaw, pitch);

        let mut primary = WeaponInput::none();
        let mut secondary: Option<WeaponInput> = None;
        let mut shooter = ShooterInput {
            aiming_vector,
            origin: u0.body.pos,
            aiming_origin: u0.body.pos,
            velocity: u0.body.vel,
            ground_plane: u0.body.ground_normal,
            inconsequential_target_scale: INCONSEQUENTIAL_TARGET_SCALE,
            team: u0.team,
            shooter_unit_id: u0.id as i32,
            parent_vehicle_id: -1,
            zoom_level,
            multiplayer: 1,
            grounded: u8::from(u0.body.grounded),
            seated: 0,
            using_vehicle_weapon: 0,
            ..ShooterInput::default()
        };

        let own_vehicle_handle = u0.ride.map(|r| r.handle);
        if let Some((vi, si)) = self.seat_of(ui) {
            let v = &self.vehicles[vi];
            let d = &self.vehicle_defs[v.class];
            let seat = &d.seats[si];
            let board = u0.transit.and_then(|t| t.board);
            let mseat = d.seating.get(si, board);
            let pose = crate::turret_aim::GunPose::new(v, seat, aiming_vector);
            let local_anchor = mseat.map_or(seat.anchor, |m| m.anchor);
            let anchor = if board.is_none() {
                pose.anchor(local_anchor)
            } else {
                v.world(local_anchor)
            };
            shooter.camera_position = crate::turret_aim::camera_position(
                anchor,
                aiming_vector,
                mseat.map_or(seat.camera.as_slice(), |m| m.camera_track.camera.as_slice()),
            );
            shooter.seated = 1;
            shooter.grounded = 0;
            shooter.velocity = v.velocity;
            shooter.parent_vehicle_id = (self.units.len() + v.handle as usize) as i32;
            shooter.seat_flags = mseat.map_or(seat.flags, |m| m.flags);
            shooter.vehicle_flags = d.vehicle_flags;

            if seat.flags & 0x20 == 0 {
                // Armed driver/gunner seat uses mounted vehicle weapon; unarmed driver has none.
                if let (Some(def), Some(inst)) = (
                    self.sandbox.mounts.get(&seat.weapon),
                    v.weapons[si][0].as_ref(),
                ) {
                    primary = WeaponInput::from_sim(def, inst);
                    shooter.using_vehicle_weapon = 1;
                    shooter.aiming_origin = pose.center(0);
                }
            } else {
                // Passenger seat allows personal weapons (and dual-wielding).
                let wdef = &self.sandbox.weapons[u0.primary.weapon_idx];
                primary = WeaponInput::from_sim(wdef, &u0.primary);
                if let Some(dw) = &u0.dual {
                    secondary = Some(WeaponInput::from_sim(
                        &self.sandbox.weapons[dw.weapon_idx],
                        dw,
                    ));
                }
            }
        } else {
            let wdef = &self.sandbox.weapons[u0.primary.weapon_idx];
            primary = WeaponInput::from_sim(wdef, &u0.primary);
            if let Some(dw) = &u0.dual {
                secondary = Some(WeaponInput::from_sim(
                    &self.sandbox.weapons[dw.weapon_idx],
                    dw,
                ));
            }
            let eye = u0.body.eye_pos(biped);
            shooter.camera_position = if wdef.third_person {
                crate::turret_aim::camera_position(eye, aiming_vector, &self.biped_camera.camera)
            } else {
                eye
            };
        }

        if primary.present == 0 {
            return TrackingResult::default();
        }

        let mut objects: Vec<TargetObject> =
            Vec::with_capacity(self.units.len() + self.vehicles.len());
        let mut markers: Vec<TargetMarker> =
            Vec::with_capacity(self.units.len() * 4 + self.vehicles.len() * 12);
        let mut vehicle_slots: Vec<i32> = vec![-1; self.vehicles.len()];

        // 1. Candidate vehicles (excluding shooter's own ride).
        for (vi, v) in self.vehicles.iter().enumerate() {
            if !v.active() || own_vehicle_handle == Some(v.handle) {
                continue;
            }
            let d = &self.vehicle_defs[v.class];
            let target_start = markers.len() as i32;
            let bounding_center = v.world(d.object_offset);
            let mut bounding_radius = d.object_radius.max(d.radius);

            for m in &d.targets {
                let shape = &m.shape;
                let pa = v.world(shape.points[0].bind);
                let has_second = shape.points.len() == 2;
                let pb = if has_second {
                    v.world(shape.points[1].bind)
                } else {
                    pa
                };
                bounding_radius = bounding_radius
                    .max((pa - bounding_center).len() + shape.radius)
                    .max((pb - bounding_center).len() + shape.radius);
                markers.push(TargetMarker {
                    point_a: pa,
                    point_b: pb,
                    forward: rotate(v.rot, m.forward),
                    radius: shape.radius,
                    cone_angle: shape.cone,
                    targeting_relevance: shape.relevance,
                    damage_modifier: shape.max_lock_distance,
                    model_target_index: m.model_target as i32,
                    flags: shape.flags,
                    has_second: u8::from(has_second),
                    _pad: [0; 3],
                });
            }
            // Ensure vehicle bounding sphere covers seated passengers for cone culling.
            for occupant in v.occupants.iter().flatten() {
                if let Some(p) = self.units.get(*occupant).filter(|p| p.alive) {
                    let pc = p.body.pos + Vec3::new(0.0, 0.0, p.body.height(biped) * 0.5);
                    bounding_radius =
                        bounding_radius.max((pc - bounding_center).len() + BIPED_BOUNDING_RADIUS);
                }
            }

            vehicle_slots[vi] = objects.len() as i32;
            objects.push(TargetObject {
                origin: v.pos,
                bounding_center,
                bounding_radius,
                velocity: v.velocity,
                ground_plane: Vec3::UP,
                active_camouflage: 0.0,
                object_id: (self.units.len() + v.handle as usize) as i32,
                parent_index: -1,
                team: -1,
                object_flags: 0,
                damage_flags: 0,
                unit_flags: d.unit_flags,
                vehicle_flags: d.vehicle_flags,
                model_flags: 0,
                seat_flags: 0,
                seat_index: -1,
                target_start,
                target_count: (markers.len() as i32) - target_start,
                object_type: 1,
                grounded: 0,
                hidden: 0,
                _pad: 0,
            });
        }

        // 2. Candidate bipeds (excluding the shooter).
        for target in &self.units {
            if target.id == ui {
                continue;
            }
            let (parent_index, seat_index, seat_flags) =
                if let Some((vi, si)) = self.seat_of(target.id) {
                    let d = &self.vehicle_defs[self.vehicles[vi].class];
                    let board = target.transit.and_then(|t| t.board);
                    let sflags = d
                        .seating
                        .get(si, board)
                        .map_or(d.seats[si].flags, |m| m.flags);
                    (vehicle_slots[vi], si as i32, sflags)
                } else {
                    (-1, -1, 0)
                };

            let target_start = markers.len() as i32;
            let (sin, cos) = target.body.yaw.sin_cos();
            let height = target.body.height(biped);
            let h_scale = height / biped.standing_height;
            let fwd = Vec3::new(cos, sin, 0.0);

            for (mi, shape) in biped.targets.iter().enumerate() {
                let pt = |n: usize| {
                    let p = shape.points[n].bind;
                    target.body.pos
                        + Vec3::new(cos * p.x - sin * p.y, sin * p.x + cos * p.y, p.z * h_scale)
                };
                let pa = pt(0);
                let has_second = shape.points.len() == 2;
                let pb = if has_second { pt(1) } else { pa };
                markers.push(TargetMarker {
                    point_a: pa,
                    point_b: pb,
                    forward: fwd,
                    radius: shape.radius,
                    cone_angle: shape.cone,
                    targeting_relevance: shape.relevance,
                    damage_modifier: shape.max_lock_distance,
                    model_target_index: mi as i32,
                    flags: shape.flags,
                    has_second: u8::from(has_second),
                    _pad: [0; 3],
                });
            }

            objects.push(TargetObject {
                origin: target.body.pos,
                bounding_center: target.body.pos + Vec3::new(0.0, 0.0, height * 0.5),
                bounding_radius: BIPED_BOUNDING_RADIUS,
                velocity: target.body.vel,
                ground_plane: target.body.ground_normal,
                active_camouflage: target.vit.camo.strength,
                object_id: target.id as i32,
                parent_index,
                team: target.team,
                object_flags: 0,
                damage_flags: if target.alive { 0 } else { 1 << 2 },
                unit_flags: 0,
                vehicle_flags: 0,
                model_flags: 0,
                seat_flags,
                seat_index,
                target_start,
                target_count: (markers.len() as i32) - target_start,
                object_type: 0,
                grounded: u8::from(target.body.grounded && parent_index < 0),
                hidden: 0,
                _pad: 0,
            });
        }

        track(
            &shooter,
            Some(&primary),
            secondary.as_ref(),
            &objects,
            &markers,
            Some(&self.world),
            shot,
        )
    }
}
