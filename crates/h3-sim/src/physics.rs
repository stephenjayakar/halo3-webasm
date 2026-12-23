//! Exact 30 Hz Halo 3 biped movement, crouch-jump, slope, and lift physics.

use crate::bvh::CollisionMesh;
use crate::clock::{DT, TICK_HZ};
use crate::data::{Field, Placement};
use crate::math::Vec3;
use crate::sandbox::BipedConfig;

pub const BTN_FIRE_PRIMARY: u32 = 1 << 0;
pub const BTN_JUMP: u32 = 1 << 1;
pub const BTN_CROUCH: u32 = 1 << 2;
pub const BTN_ZOOM: u32 = 1 << 3;
pub const BTN_MELEE: u32 = 1 << 4;
pub const BTN_RELOAD: u32 = 1 << 5;
pub const BTN_GRENADE: u32 = 1 << 6;
pub const BTN_SWITCH_WEAPON: u32 = 1 << 7;
pub const BTN_FIRE_LEFT: u32 = 1 << 8;
pub const BTN_EQUIP: u32 = 1 << 9;
pub const BTN_RELOAD_LEFT: u32 = 1 << 10;
pub const BTN_DUAL_WIELD: u32 = 1 << 11;
pub const BTN_BOOST: u32 = 1 << 15;

pub const STEP_HEIGHT: f32 = 0.22;

#[derive(Clone, Copy, Debug, Default)]
pub struct PlayerInput {
    pub move_fwd: f32,
    pub move_right: f32,
    pub yaw: f32,
    pub pitch: f32,
    pub buttons: u32,
    pub prev_buttons: u32,
    pub switch_grenade: i32,
    pub give_weapon_idx: i32,
    pub give_equip_idx: i32,
}

impl PlayerInput {
    #[inline]
    pub fn held(&self, bit: u32) -> bool {
        (self.buttons & bit) != 0
    }

    #[inline]
    pub fn pressed(&self, bit: u32) -> bool {
        (self.buttons & bit) != 0 && (self.prev_buttons & bit) == 0
    }

    #[inline]
    pub fn released(&self, bit: u32) -> bool {
        (self.buttons & bit) == 0 && (self.prev_buttons & bit) != 0
    }
}

#[derive(Clone, Debug)]
pub struct BipedBody {
    pub pos: Vec3,
    pub prev_pos: Vec3,
    pub vel: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub prev_yaw: f32,
    pub prev_pitch: f32,
    pub crouch_frac: f32,
    pub grounded: bool,
    pub ground_normal: Vec3,
    pub support: crate::moving_ground::Support,
    pub in_lift: bool,
    pub phantom_flags: u32,
    pub air_ticks: u32,
    pub walk_phase: f32,
}

impl BipedBody {
    pub fn new(pos: Vec3, yaw: f32) -> Self {
        Self {
            pos,
            prev_pos: pos,
            vel: Vec3::ZERO,
            yaw,
            pitch: 0.0,
            prev_yaw: yaw,
            prev_pitch: 0.0,
            crouch_frac: 0.0,
            grounded: true,
            ground_normal: Vec3::UP,
            support: Default::default(),
            in_lift: false,
            phantom_flags: 0,
            air_ticks: 0,
            walk_phase: 0.0,
        }
    }

    #[inline]
    pub fn height(&self, cfg: &BipedConfig) -> f32 {
        cfg.standing_height + (cfg.crouching_height - cfg.standing_height) * self.crouch_frac
    }

    #[inline]
    pub fn bounding_center(&self, cfg: &BipedConfig) -> Vec3 {
        let mut local = cfg.bound_center;
        local.z *= self.height(cfg) / cfg.standing_height;
        self.pos + crate::vehicles::rotate(Vec3::new(self.yaw,0.,0.),local)
    }

    #[inline]
    pub fn eye_height(&self, cfg: &BipedConfig) -> f32 {
        cfg.standing_eye + (cfg.crouching_eye - cfg.standing_eye) * self.crouch_frac
    }

    #[inline]
    pub fn eye_pos(&self, cfg: &BipedConfig) -> Vec3 {
        self.pos + Vec3::new(0.0, 0.0, self.eye_height(cfg))
    }

    #[inline]
    pub fn forward_dir(&self) -> Vec3 {
        let cp = self.pitch.cos();
        Vec3::new(self.yaw.cos() * cp, self.yaw.sin() * cp, self.pitch.sin())
    }

    #[inline]
    pub fn horizontal_forward(&self) -> Vec3 {
        Vec3::new(self.yaw.cos(), self.yaw.sin(), 0.0)
    }

    #[inline]
    pub fn horizontal_right(&self) -> Vec3 {
        Vec3::new(self.yaw.sin(), -self.yaw.cos(), 0.0)
    }
}

#[derive(Clone, Debug)]
pub struct CompiledLiftField {
    pub force: crate::map_phantom::Force,
    pub geometry: crate::map_phantom::Geometry,
    pub vehicles: bool,
    pub marker_name: String,
    pub is_polyhedron: bool,
    pub lift_pos: Vec3,
    pub center: Vec3,
    pub axes: [Vec3; 3],
    pub half_extents: Vec3,
    pub direction: Vec3,
    pub direction_cap_vector: Vec3,
    pub direction_acc: f32,
    pub direction_max_vel: f32,
    pub planes: Vec<(Vec3, f32)>,
}

impl CompiledLiftField {
    pub fn from_meta(f: &Field, lift_pos: Vec3) -> Self {
        let p = &f.phantom;
        let get_f = |k: &str| p.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        Self {
            force: crate::map_phantom::Force::new(p, f.derived_world.marker, f.derived_world.direction),
            geometry: crate::map_phantom::Geometry::compile(f),
            vehicles: f.vehicles,
            marker_name: p
                .get("marker name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            is_polyhedron: f.kind == "polyhedra",
            lift_pos,
            center: f.derived_world.center,
            axes: f.derived_world.axes,
            half_extents: f.derived_world.half_extents,
            direction: f.derived_world.direction.normalize_or_zero(),
            direction_cap_vector: f.derived_world.direction_cap_vector,
            direction_acc: get_f("direction acc"),
            direction_max_vel: get_f("direction max vel"),
            planes: f.planes.iter().map(|pl| (pl.normal, pl.w)).collect(),
        }
    }

    #[inline]
    pub fn contains_point(&self, p: Vec3, margin: f32) -> bool {
        if self.is_polyhedron && !self.planes.is_empty() {
            let d = p - self.lift_pos;
            let local_p = Vec3::new(
                d.dot(self.axes[0]),
                d.dot(self.axes[1]),
                d.dot(self.axes[2]),
            );
            return self
                .planes
                .iter()
                .all(|&(n, w)| n.dot(local_p) + w <= margin);
        }
        let d = p - self.center;
        let x = d.dot(self.axes[0]).abs();
        let y = d.dot(self.axes[1]).abs();
        let z = d.dot(self.axes[2]).abs();
        x <= self.half_extents.x + margin
            && y <= self.half_extents.y + margin
            && z <= self.half_extents.z + margin
    }


}

#[derive(Clone, Debug)]
pub struct CompiledLift {
    pub id: String,
    pub position: Vec3,
    pub fields: Vec<CompiledLiftField>,
}

impl CompiledLift {
    pub fn from_placements(placements: &[Placement]) -> Vec<Self> {
        placements
            .iter()
            .map(|p| Self {
                id: p.id.clone(),
                position: p.position,
                fields: p
                    .fields
                    .iter()
                    .map(|f| CompiledLiftField::from_meta(f, p.position))
                    .collect(),
            })
            .collect()
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PhysicsStepEvents {
    pub jumped: bool,
    pub landed_vel: f32,
    pub entered_lift: bool,
    pub hit_kill_z: bool,
}

#[inline]
pub fn normalize_move_axes(raw_fwd: f32, raw_right: f32) -> (f32, f32) {
    let mut fwd = if raw_fwd.is_finite() {
        raw_fwd.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    let mut right = if raw_right.is_finite() {
        raw_right.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    let len_sq = fwd * fwd + right * right;
    if len_sq > 1.0 {
        let inv = 1.0 / len_sq.sqrt();
        fwd *= inv;
        right *= inv;
    }
    (crate::source::snap(fwd), crate::source::snap(right))
}

#[allow(clippy::too_many_arguments)]
pub fn step_biped_physics(
    body: &mut BipedBody,
    input: &PlayerInput,
    cfg: &BipedConfig,
    world: &CollisionMesh,
    lifts: &[CompiledLift],
    active_grav_lifts: &[crate::map_phantom::Device],
    kill_z: Option<f32>,
    weapon_fwd_pen: f32,
    weapon_side_pen: f32,
    melee_override_vel: Option<Vec3>,
) -> PhysicsStepEvents {
    step_biped_physics_with_speed(
        body,
        input,
        cfg,
        world,
        lifts,
        active_grav_lifts,
        kill_z,
        weapon_fwd_pen,
        weapon_side_pen,
        melee_override_vel,
        1.0,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn step_biped_physics_with_speed(
    body: &mut BipedBody,
    input: &PlayerInput,
    cfg: &BipedConfig,
    world: &CollisionMesh,
    lifts: &[CompiledLift],
    active_grav_lifts: &[crate::map_phantom::Device],
    kill_z: Option<f32>,
    weapon_fwd_pen: f32,
    weapon_side_pen: f32,
    melee_override_vel: Option<Vec3>,
    speed_mult: f32,
) -> PhysicsStepEvents {
    step_biped_physics_with_traits(
        body,
        input,
        cfg,
        world,
        lifts,
        active_grav_lifts,
        kill_z,
        weapon_fwd_pen,
        weapon_side_pen,
        melee_override_vel,
        speed_mult,
        1.0,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn step_biped_physics_with_traits(
    body: &mut BipedBody,
    input: &PlayerInput,
    cfg: &BipedConfig,
    world: &CollisionMesh,
    lifts: &[CompiledLift],
    active_grav_lifts: &[crate::map_phantom::Device],
    kill_z: Option<f32>,
    weapon_fwd_pen: f32,
    weapon_side_pen: f32,
    melee_override_vel: Option<Vec3>,
    speed_mult: f32,
    gravity_mult: f32,
) -> PhysicsStepEvents {
    let mut events = PhysicsStepEvents::default();

    body.prev_pos = body.pos;
    body.prev_yaw = body.yaw;
    body.prev_pitch = body.pitch;
    body.yaw = if input.yaw.is_finite() {
        (input.yaw + std::f32::consts::PI).rem_euclid(std::f32::consts::TAU) - std::f32::consts::PI
    } else {
        body.yaw
    };
    body.pitch = if input.pitch.is_finite() {
        input.pitch.clamp(-1.55, 1.55)
    } else {
        body.pitch
    };

    let (fwd, right) = normalize_move_axes(input.move_fwd, input.move_right);

    // Crouch transition and airborne crouch-jump pill tuck, with overhead ceiling clearance check.
    let old_crouch = body.crouch_frac;
    let crouch_step = DT / cfg.crouch_transition_time.max(DT);
    let mut new_crouch = if input.held(BTN_CROUCH) {
        (old_crouch + crouch_step).min(1.0)
    } else {
        (old_crouch - crouch_step).max(0.0)
    };
    let height_delta = cfg.standing_height - cfg.crouching_height;
    if new_crouch < old_crouch {
        // Unfold the legs in the air without sweeping an already enlarged
        // capsule through the floor. Only the old shape can be moved first.
        let drop = (old_crouch - new_crouch) * height_delta;
        let mut scratch = Vec::new();
        let mut lower = body.pos.z;
        if !body.grounded {
            // This shape change has no lateral movement. Do not take the
            // Z coordinate of a sliding sweep on an inclined floor.
            let mut fits = |z| {
                !world.overlaps_capsule(
                    Vec3::new(body.pos.x, body.pos.y, z),
                    cfg.radius,
                    body.height(cfg),
                    &mut scratch,
                )
            };
            let mut limit = body.pos.z - drop;
            if fits(limit) {
                lower = limit;
            } else {
                for _ in 0..12 {
                    let mid = (lower + limit) * 0.5;
                    if fits(mid) {
                        lower = mid;
                    } else {
                        limit = mid;
                    }
                }
            }
        }
        let feet_at = |c: f32| {
            Vec3::new(
                body.pos.x,
                body.pos.y,
                (body.pos.z - (old_crouch - c) * height_delta).max(lower),
            )
        };
        let mut fits = |c: f32| {
            world.can_stand_at(
                feet_at(c),
                cfg.radius,
                cfg.standing_height - height_delta * c,
                &mut scratch,
            )
        };
        if !fits(new_crouch) {
            let (mut lo, mut hi) = (new_crouch, old_crouch);
            for _ in 0..10 {
                let mid = (lo + hi) * 0.5;
                if fits(mid) {
                    hi = mid;
                } else {
                    lo = mid;
                }
            }
            new_crouch = hi;
        }
        body.pos = feet_at(new_crouch);
    } else if !body.grounded {
        body.pos.z += height_delta * (new_crouch - old_crouch);
    }
    body.crouch_frac = new_crouch;

    let cur_height = body.height(cfg);
    let was_grounded = body.grounded;
    let was_in_lift = body.in_lift;

    body.support.begin(world, &mut body.pos, &mut body.vel, cfg.radius, cfg.max_slope_cos,
        body.grounded && !was_in_lift && melee_override_vel.is_none());
    if let Some(ov) = melee_override_vel {
        body.vel = ov;
    } else {
        let c = body.crouch_frac;
        let sm = speed_mult.max(0.1);
        let fwd_scale = (1.0 - weapon_fwd_pen.clamp(0.0, 0.9)).max(0.1) * sm;
        let side_scale = (1.0 - weapon_side_pen.clamp(0.0, 0.9)).max(0.1) * sm;

        let max_fwd = (cfg.run_forward + (cfg.sneak_forward - cfg.run_forward) * c) * fwd_scale;
        let max_back = (cfg.run_backward + (cfg.sneak_backward - cfg.run_backward) * c) * fwd_scale;
        let max_side =
            (cfg.run_sideways + (cfg.sneak_sideways - cfg.run_sideways) * c) * side_scale;
        let ground_accel = (cfg.run_accel + (cfg.sneak_accel - cfg.run_accel) * c) * sm;

        let fwd_speed = if fwd >= 0.0 { max_fwd } else { max_back };
        let desired_xy = body.horizontal_forward() * (fwd * fwd_speed)
            + body.horizontal_right() * (right * max_side);

        // character_physics_mode_ground.cpp::update_internal applies the
        // acceleration limit in 3D on slopes. Air control leaves Z alone.
        let desired = if body.grounded {
            crate::source::walk(desired_xy, body.ground_normal, &cfg.slopes)
        } else {
            Vec3::new(desired_xy.x, desired_xy.y, body.vel.z)
        };
        let base_accel = if body.grounded {
            ground_accel
        } else {
            cfg.air_accel * sm
        };
        body.vel +=
            crate::source::velocity_change(body.vel, desired - body.vel, base_accel, body.grounded);
    }

    // Jump floor.
    if body.grounded && input.pressed(BTN_JUMP) {
        body.vel.z = body.vel.z.max(cfg.jump_velocity);
        body.grounded = false;
        events.jumped = true;
    }

    // havok_component.cpp::update_phantoms_which_intersect_shape_phantom
    // uses the full character capsule. Entry-only volumes update flags
    // without necessarily accelerating the body.
    let capsule = crate::map_phantom::Capsule {
        a: body.pos + Vec3::UP * cfg.radius,
        b: body.pos + Vec3::UP * (cur_height - cfg.radius),
        radius: cfg.radius,
    };
    let mut query = crate::map_phantom::Query::new(body.bounding_center(cfg), body.vel, 0, body.phantom_flags);
    query.apply(capsule, lifts, active_grav_lifts);
    body.phantom_flags = query.flags;
    body.vel = query.velocity;
    let in_lift = query.accelerated();
    if in_lift {
        body.grounded = false;
    }
    body.in_lift = in_lift;
    events.entered_lift = in_lift && !was_in_lift;

    let gravity = cfg.gravity * gravity_mult.max(0.1);
    if !body.grounded {
        body.vel.z -= 0.5 * gravity * DT;
    }

    // Havok's continuous contacts are transient in the BVH sweep adapter.
    // Reacquire support using the source adhesion branch. A separating
    // jump, launch or lunge must never be pulled back onto its takeoff face.
    if body.grounded && !in_lift && melee_override_vel.is_none() {
        body.vel -= body.ground_normal * crate::source::adhesion(body.vel, cfg.adhesion);
    }
    let pre_vz = body.vel.z;
    let res = world.resolve_capsule(
        body.pos,
        body.vel * DT,
        cfg.radius,
        cur_height,
        cfg.max_slope_cos,
        if body.grounded { STEP_HEIGHT } else { 0.0 },
    );
    body.pos = res.feet;
    body.vel = res.vel * TICK_HZ;
    body.support.finish(&mut body.vel);
    body.grounded = res.grounded && !in_lift;
    body.ground_normal = res.ground_normal;

    if !body.grounded {
        body.vel.z -= 0.5 * gravity * DT;
    }

    if !was_grounded && body.grounded {
        events.landed_vel = (-pre_vz).max(0.0);
    }

    if body.grounded {
        body.air_ticks = 0;
        let horiz_speed = body.vel.xy_len();
        if horiz_speed > 0.15 {
            body.walk_phase += horiz_speed * DT * 1.4;
        }
    } else {
        body.air_ticks = body.air_ticks.saturating_add(1);
    }

    if let Some(kz) = kill_z {
        if body.pos.z < kz {
            events.hit_kill_z = true;
        }
    }

    events
}

/// Character contact adapter for the scalar collision world. The contact
/// point/normal and signed gap come from hkCollideCapsuleUtil. Project the
/// normal constraint for equal-mass characters, preserving tangential motion.
/// See physics/havok.cpp, SOLVER_PRESET_8ITER_SOFT. The browser's static BVH
/// clips each correction in place of a full Havok simulation island.
pub fn solve_character_contacts(
    units: &mut [crate::game::Unit],
    cfg: &BipedConfig,
    world: &CollisionMesh,
) {
    for _ in 0..8 {
        let mut changed = false;
        for j in 1..units.len() {
            let (others, rest) = units.split_at_mut(j);
            let b = &mut rest[0];
            if !b.alive || b.ride.is_some() {
                continue;
            }
            let b = &mut b.body;
            for a in others.iter_mut().filter(|u| u.alive && u.ride.is_none()) {
                let a = &mut a.body;
                let delta = a.pos - b.pos;
                if delta.x.abs() > 2.0 * cfg.radius
                    || delta.y.abs() > 2.0 * cfg.radius
                    || delta.z.abs() > cfg.standing_height
                {
                    continue;
                }
                let Some((normal, gap)) = crate::source::capsule_contact(
                    a.pos,
                    a.height(cfg),
                    cfg.radius,
                    b.pos,
                    b.height(cfg),
                    cfg.radius,
                ) else {
                    continue;
                };
                let closing = (a.vel - b.vel).dot(normal).min(0.0);
                let above = normal.z >= cfg.max_slope_cos;
                let below = -normal.z >= cfg.max_slope_cos;
                let weight = if above && b.grounded {
                    1.0
                } else if below && a.grounded {
                    0.0
                } else {
                    0.5
                };
                if closing < 0.0 {
                    a.vel -= normal * (closing * weight);
                    b.vel += normal * (closing * (1.0 - weight));
                }
                for (body, dir, share) in [(a, normal, weight), (&mut *b, -normal, 1.0 - weight)] {
                    if gap < -1.0e-5 && share > 0.0 {
                        let moved = world.resolve_capsule(
                            body.pos,
                            dir * (-gap * share),
                            cfg.radius,
                            body.height(cfg),
                            cfg.max_slope_cos,
                            0.0,
                        );
                        body.pos = moved.feet;
                        changed = true;
                    }
                    if dir.z >= cfg.max_slope_cos && body.vel.dot(dir) <= 1.0e-5 && !body.in_lift {
                        body.grounded = true;
                        body.air_ticks = 0;
                        body.ground_normal = dir;
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }
}
