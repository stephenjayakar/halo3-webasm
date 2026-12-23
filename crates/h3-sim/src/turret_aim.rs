//! Simulation-side attachment, aiming screen and firing ray for a mounted weapon.
//! The decoded keys come from the vehicle graph. Resolve the camera and trigger
//! from one pose, with none of the local observer's sub-tick render state.
use crate::{
    bvh::CollisionMesh,
    math::Vec3,
    vehicles::{axes, rotate, Seat, Vehicle},
    weapons::{ray_intersect_unit, UnitSnapshot},
};
use serde::Deserialize;
use std::ffi::c_void;

#[derive(Clone, Copy, Debug)]
#[repr(C)]
struct Mat {
    scale: f32,
    axes: [Vec3; 3],
    pos: Vec3,
}
impl Mat {
    fn new([f, l, u, pos]: [Vec3; 4]) -> Self {
        Self {
            scale: 1.,
            axes: [f, l, u],
            pos,
        }
    }
    fn identity() -> Self {
        Self {
            scale: 1.,
            axes: axes(Vec3::ZERO),
            pos: Vec3::ZERO,
        }
    }
    fn vector(self, p: Vec3) -> Vec3 {
        self.axes[0] * p.x + self.axes[1] * p.y + self.axes[2] * p.z
    }
    fn inverse(self, p: Vec3) -> Vec3 {
        Vec3::new(
            self.axes[0].dot(p),
            self.axes[1].dot(p),
            self.axes[2].dot(p),
        )
    }
}
fn from_flat(a: &[f32; 12]) -> Mat {
    Mat::new(std::array::from_fn(|i| {
        Vec3::new(a[3 * i], a[3 * i + 1], a[3 * i + 2])
    }))
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[repr(C)]
struct Bounds {
    right_yaw: f32,
    left_yaw: f32,
    right_frames: i32,
    left_frames: i32,
    down_pitch: f32,
    up_pitch: f32,
    down_frames: i32,
    up_frames: i32,
}
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct Blend {
    a: f32,
    b: f32,
    t: f32,
}
#[derive(Clone, Debug, Deserialize)]
struct Motion {
    frames: usize,
    screen: Bounds,
    tracks: Vec<(usize, String, Vec<f32>)>,
}
#[derive(Clone, Debug)]
struct Joint {
    bind: Mat,
    parent: i32,
    keys: Vec<[f32; 8]>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct Mount {
    attach: [f32; 12],
    joints: Vec<(i32, [f32; 12])>,
    markers: [Vec<(i32, Vec3)>; 2],
    clip: Option<Motion>,
    camera_node: i32,
    #[serde(skip)]
    channels: Vec<Joint>,
}

#[repr(C)]
pub(crate) struct Shot {
    position: Vec3,
    center: Vec3,
    direction: Vec3,
    projectile: [f32; 4],
    players: i32,
    primary: i32,
    tick: i32,
    world: *const c_void,
    cast: Cast,
}

type Cast = unsafe extern "C" fn(*const c_void, &Vec3, &Vec3) -> f32;
extern "C" {
    fn h3_mount_frames(bounds: &Bounds, component: &Mat, dir: &Vec3, blend: &mut Blend);
    fn h3_mount_joint(
        bind: &Mat,
        parent: &Mat,
        keys: *const [f32; 8],
        count: i32,
        blend: &Blend,
        delta: &mut Mat,
    );
    fn h3_mount_camera(track: *const [f32; 6], count: i32, position: &mut Vec3, direction: &Vec3);
}

impl Mount {
    pub fn prepare(&mut self) -> Result<(), String> {
        self.channels.clear();
        for (i, &(parent, ref bind)) in self.joints.iter().enumerate() {
            if parent < -1 || parent >= i as i32 {
                return Err("invalid vehicle aiming hierarchy".into());
            }
            self.channels.push(Joint {
                bind: from_flat(bind),
                parent,
                keys: Vec::new(),
            });
        }
        let Some(clip) = &self.clip else {
            return Ok(());
        };
        let b = clip.screen;
        if !(1..=256).contains(&clip.frames)
            || [b.right_frames, b.left_frames, b.up_frames, b.down_frames]
                .iter()
                .any(|&i| !(0..=255).contains(&i))
            || ((b.right_frames + b.left_frames + 1) * (b.up_frames + b.down_frames + 1)) as usize
                != clip.frames
        {
            return Err("bad turret screen dimensions".into());
        }
        for (i, kind, vals) in &clip.tracks {
            let (offset, width) = match kind.as_str() {
                "q" => (0, 4),
                "p" => (4, 3),
                "s" => (7, 1),
                _ => return Err("turret track type".into()),
            };
            let j = self.channels.get_mut(*i).ok_or("turret animation node")?;
            j.keys.resize(clip.frames, [0., 0., 0., 1., 0., 0., 0., 1.]);
            if vals.len() != width && vals.len() != clip.frames * width {
                return Err("turret track length".into());
            }
            for (n, k) in j.keys.iter_mut().enumerate() {
                let start = if vals.len() == width { 0 } else { n * width };
                k[offset..offset + width].copy_from_slice(&vals[start..start + width]);
            }
        }
        Ok(())
    }
    fn joint(&self, node: i32, blend: &Blend, delta: &mut Mat) {
        let Some(j) = self.channels.get(node as usize) else {
            return;
        };
        if j.parent >= 0 {
            self.joint(j.parent, blend, delta);
        }
        if !j.keys.is_empty() {
            let parent = self
                .channels
                .get(j.parent as usize)
                .map_or_else(Mat::identity, |p| p.bind);
            unsafe {
                h3_mount_joint(
                    &j.bind,
                    &parent,
                    j.keys.as_ptr(),
                    j.keys.len() as i32,
                    blend,
                    delta,
                )
            }
        }
    }
}

pub struct GunPose<'a> {
    pub seat: &'a Seat,
    vehicle: &'a Vehicle,
    attach: Mat,
    blend: Blend,
}
impl<'a> GunPose<'a> {
    pub fn new(v: &'a Vehicle, seat: &'a Seat, aim: Vec3) -> Self {
        let mut blend = Blend::default();
        let mut attach = Mat::identity();
        if let Some(m) = &seat.mount {
            attach = from_flat(&m.attach);
            if let Some(c) = &m.clip {
                let mut component = attach;
                for axis in &mut component.axes {
                    *axis = rotate(v.rot, *axis);
                }
                unsafe { h3_mount_frames(&c.screen, &component, &aim, &mut blend) }
            }
        }
        Self {
            seat,
            vehicle: v,
            attach,
            blend,
        }
    }
    fn marker(&self, point: Vec3, forward: Vec3, node: i32) -> (Vec3, Vec3) {
        let mut delta = Mat::identity();
        if let Some(m) = &self.seat.mount {
            m.joint(node, &self.blend, &mut delta);
        }
        let a = self.attach;
        let p = delta.pos + delta.vector(a.inverse(point - a.pos)) * delta.scale;
        let f = delta.vector(a.inverse(forward));
        (
            self.vehicle.world(a.pos + a.vector(p)),
            rotate(self.vehicle.rot, a.vector(f)).normalize_or_zero(),
        )
    }
    pub fn anchor(&self, base: Vec3) -> Vec3 {
        let node = self.seat.mount.as_ref().map_or(-1, |m| m.camera_node);
        if node < 0 {
            return self.vehicle.world(base);
        }
        self.marker(base, Vec3::ZERO, node).0
    }
    pub fn trigger(&self, alt: usize, index: usize) -> (Vec3, Vec3) {
        let markers = &self.seat.triggers[alt];
        let i = index % markers.len().max(1);
        let &(node, forward) = self
            .seat
            .mount
            .as_ref()
            .and_then(|m| m.markers[alt].get(i))
            .unwrap_or(&(-1, Vec3::new(1., 0., 0.)));
        self.marker(
            markers.get(i).copied().unwrap_or(self.seat.pos),
            forward,
            node,
        )
    }
    pub fn center(&self, alt: usize) -> Vec3 {
        // weapons.cpp::weapon_get_trigger_position averages all the markers.
        let n = self.seat.triggers[alt].len().max(1);
        let mut result = Vec3::ZERO;
        for i in 0..n {
            result += self.trigger(alt, i).0;
        }
        result * (1.0 / n as f32)
    }
}

pub fn camera_position(mut anchor: Vec3, aim: Vec3, track: &[[f32; 6]]) -> Vec3 {
    if track.len() >= 4 {
        unsafe { h3_mount_camera(track.as_ptr(), track.len() as i32, &mut anchor, &aim) }
    }
    anchor
}

struct Query<'a> {
    world: &'a CollisionMesh,
    units: &'a [UnitSnapshot],
    vehicle: &'a Vehicle,
    owner: usize,
}
unsafe extern "C" fn cast(ctx: *const c_void, origin: &Vec3, vector: &Vec3) -> f32 {
    let q = unsafe { &*ctx.cast::<Query<'_>>() };
    let len = vector.len();
    if len <= 0.0 {
        return 1.0;
    }
    let dir = *vector * (1. / len);
    let mut t = q
        .world
        .projectile_ray(*origin, dir, len)
        .map_or(len, |h| h.t);
    for obj in &q.world.dynamic {
        if obj.carries(q.owner) || obj.instance() == (crate::vehicles::INSTANCE | q.vehicle.handle)
        {
            continue;
        }
        if let Some(hit) = obj.cast(*origin, dir, 0., t) {
            t = t.min(hit.t);
        }
    }
    for u in q.units {
        if !u.alive || u.id == q.owner || q.vehicle.occupants.contains(&Some(u.id)) {
            continue;
        }
        if let Some((distance, ..)) = ray_intersect_unit(*origin, dir, t, 0., u) {
            t = t.min(distance);
        }
    }
    t / len
}

impl GunPose<'_> {
    #[allow(clippy::too_many_arguments)]
    pub fn ray(
        &self,
        sim: &crate::game::Simulation,
        units: &[UnitSnapshot],
        owner: usize,
        alt: usize,
        index: usize,
        input: &crate::physics::PlayerInput,
        projectile: Option<usize>,
    ) -> (Vec3, Vec3) {
        let world = &sim.world;
        let (tip, direction) = self.trigger(alt, index);
        let anchor = self.anchor(self.seat.anchor);
        let mut position = tip;
        unsafe {
            h3_mount_origin(
                std::ptr::from_ref(world).cast(),
                structure,
                &anchor,
                &tip,
                &mut position,
            );
        }
        let center = if self.seat.triggers[alt].len() > 1 {
            self.center(alt)
        } else {
            position
        };
        let ctx = Query {
            world,
            units,
            vehicle: self.vehicle,
            owner,
        };
        let projectile = projectile.map_or([0.; 4], |i| {
            let p = &sim.sandbox.projectiles[i];
            [
                p.initial_velocity,
                p.velocity_scale[0],
                p.velocity_scale[1],
                p.max_lead_time,
            ]
        });
        let mut shot = Shot {
            position,
            center,
            direction,
            projectile,
            players: sim.units.len() as i32,
            primary: 1, // both triggers on the same primary mounted weapon
            tick: sim.sim_tick as i32,
            world: std::ptr::from_ref(&ctx).cast(),
            cast,
        };
        sim.compute_tracking_for(owner, input.yaw, input.pitch, -1, Some(&mut shot));
        (position, shot.direction)
    }
}

#[repr(C)]
struct Barrel {
    flags: u32,
    minimum: f32,
    lower: f32,
    upper: f32,
    dual_minimum: f32,
    dual_lower: f32,
    dual_upper: f32,
    distribution: i16,
    angle: f32,
}
const _: () = assert!(std::mem::size_of::<Barrel>() == 36);
type Line = unsafe extern "C" fn(*const c_void, &Vec3, &Vec3, &mut Vec3) -> bool;
extern "C" {
    fn h3_mount_marker_mask(flags: u32, previous: u32, markers: i16) -> u32;
    fn h3_mount_scatter(seed: &mut u32, barrel: &Barrel, fraction: f32, dir: &mut Vec3);
    fn h3_mount_origin(world: *const c_void, line: Line, eye: &Vec3, tip: &Vec3, out: &mut Vec3);
}
unsafe extern "C" fn structure(world: *const c_void, a: &Vec3, b: &Vec3, out: &mut Vec3) -> bool {
    let mesh = unsafe { &*world.cast::<CollisionMesh>() };
    let d = *b - *a;
    if let Some(hit) = mesh.projectile_ray(*a, d.normalize_or_zero(), d.len()) {
        *out = hit.pos;
        return true;
    }
    false
}

// weapon_barrel_fire allocates one firing event. weapon_barrel_create_projectiles
// resolves its selected markers after shooting, without charging ammo, heat or
// recovery twice for a paired launch. Emitter slots 1..32 are personal weapons.
#[allow(clippy::too_many_arguments)]
pub(crate) fn place_shots(
    sim: &mut crate::game::Simulation,
    units: &[UnitSnapshot],
    owner: usize,
    vi: usize,
    index: usize,
    alt: usize,
    input: &crate::physics::PlayerInput,
    start: usize,
    fx_start: usize,
    mut seed: u32,
) -> Vec3 {
    use crate::weapons::VfxKind;
    let v = &sim.vehicles[vi];
    let seat = &sim.vehicle_defs[v.class].seats[index];
    let instance = v.weapons[index][alt].as_ref().unwrap();
    let key = if alt == 0 {
        seat.weapon.clone()
    } else {
        format!("{}#1", seat.weapon)
    };
    let b = &sim.sandbox.mounts[&key].barrels[0];
    let barrel = Barrel {
        flags: b.flags,
        minimum: b.minimum_error,
        lower: b.error_angle[0],
        upper: b.error_angle[1],
        dual_minimum: 0.,
        dual_lower: 0.,
        dual_upper: 0.,
        distribution: i16::from(b.distribution_function),
        angle: b.distribution_angle,
    };
    let marker_count = seat.triggers[alt].len();
    debug_assert!(marker_count <= 8);
    let mut mask =
        unsafe { h3_mount_marker_mask(b.flags, instance.marker_shots, marker_count.min(8) as i16) };
    let gun = GunPose::new(
        v,
        seat,
        crate::math::yaw_pitch_to_dir(input.yaw, input.pitch),
    );
    let end = sim.projectiles.len();
    let fx_end = sim.vfx.len();
    let mut first = None;
    while mask != 0 {
        let marker = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        let (tip, dir) = gun.ray(sim, units, owner, alt, marker, input, b.projectile);
        let emitter = 64 + 16 * owner as u16 + 8 * alt as u16 + marker as u16;
        let (p0, f0) = if first.is_some() {
            let indexes = (sim.projectiles.len(), sim.vfx.len());
            sim.projectiles.extend_from_within(start..end);
            sim.vfx.extend_from_within(fx_start..fx_end);
            for p in &mut sim.projectiles[indexes.0..] {
                p.id = sim.next_id;
                sim.next_id = sim.next_id.wrapping_add(1);
            }
            indexes
        } else {
            first = Some(tip);
            (start, fx_start)
        };
        for p in &mut sim.projectiles[p0..] {
            let mut forward = dir;
            unsafe {
                h3_mount_scatter(&mut seed, &barrel, instance.error_frac, &mut forward);
            }
            p.emitter = emitter;
            p.pos = tip;
            p.prev_pos = tip;
            p.vel = forward * sim.sandbox.projectiles[p.def_idx].initial_velocity.max(1.);
        }
        for fx in &mut sim.vfx[f0..] {
            if let VfxKind::MuzzleFlash(e, ..) = &mut fx.kind {
                *e = emitter;
                fx.pos = tip;
                fx.end_pos = tip;
            }
            if let VfxKind::Tracer(e) | VfxKind::Beam(e) = &mut fx.kind {
                *e = emitter;
                fx.pos = tip;
            }
        }
    }
    first.unwrap_or(v.pos)
}
