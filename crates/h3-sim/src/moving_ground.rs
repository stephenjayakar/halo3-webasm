//! Browser character proxy boundary for authored moving bases. Resolve the
//! normal walking, slope, ceiling and step queries against the detailed solid
//! parts. Only the stationary BSP is sent to Havok as a static mesh.
use crate::{
    bvh::{CollisionMesh, CollisionTri},
    math::{Aabb, Vec3},
    vehicles::{axes, Definition, Vehicle, INSTANCE},
};
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
pub struct Region {
    pub x0: f32,
    pub x1: f32,
    pub y0: f32,
    pub y1: f32,
    pub z0: f32,
    pub z1: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Pose {
    scale: f32,
    basis: [Vec3; 3],
    position: Vec3,
}
impl Pose {
    fn new(position: Vec3, rotation: Vec3) -> Self {
        Self {
            scale: 1.,
            basis: axes(rotation),
            position,
        }
    }
    fn point(self, p: Vec3) -> Vec3 {
        self.position + self.basis[0] * p.x + self.basis[1] * p.y + self.basis[2] * p.z
    }
}
#[repr(C)]
#[derive(Clone, Debug)]
struct Component {
    pose: Pose,
    center: Vec3,
    linear: Vec3,
    angular: Vec3,
}
#[derive(Clone, Debug)]
pub(crate) struct Platform {
    pub bounds: Aabb,
    pub range: std::ops::Range<usize>,
    key: u32,
    component: Component,
    previous: Pose,
}

extern "C" {
    fn h3_ground_carry(previous: &Pose, current: &Pose, point: &mut Vec3);
    fn h3_ground_from_mover(
        body: *const Component,
        previous: &Pose,
        pos: &Vec3,
        origin: &mut Vec3,
        velocity: &mut Vec3,
        count: i32,
        rotation: &mut [Vec3; 3],
    );
    fn h3_ground_to_world(velocity: &mut Vec3, ground: &Vec3);
}

// The collision adapter stores the convex support planes including their
// authored convex radius. Intersect triples once, then triangulate each face
// in winding order. No proxy box or invisible ramp is introduced.
pub(crate) fn faces(parts: &[Vec<[f32; 4]>]) -> Vec<[Vec3; 3]> {
    let mut result = Vec::new();
    for part in parts {
        let plane = |i: usize| {
            let [x, y, z, d] = part[i];
            (Vec3::new(x, y, z), d)
        };
        let mut verts = vec![Vec::<Vec3>::new(); part.len()];
        for i in 0..part.len() {
            let (a, da) = plane(i);
            for j in i + 1..part.len() {
                let (b, db) = plane(j);
                for k in j + 1..part.len() {
                    let (c, dc) = plane(k);
                    let det = a.dot(b.cross(c));
                    if det.abs() < 1e-6 {
                        continue;
                    }
                    let p = (b.cross(c) * da + c.cross(a) * db + a.cross(b) * dc) * (1. / det);
                    if (0..part.len()).any(|l| {
                        let (n, d) = plane(l);
                        n.dot(p) > d + 1e-5
                    }) {
                        continue;
                    }
                    for idx in [i, j, k] {
                        if !verts[idx].iter().any(|v| v.dist_sq(p) < 1e-9) {
                            verts[idx].push(p);
                        }
                    }
                }
            }
        }
        for (i, face) in verts.iter_mut().enumerate() {
            if face.len() < 3 {
                continue;
            }
            let n = plane(i).0;
            let mid = face.iter().fold(Vec3::ZERO, |s, &v| s + v) * (1. / face.len() as f32);
            let x = (face[0] - mid).normalize_or_zero();
            let y = n.cross(x);
            let angle = |v: Vec3| (v - mid).dot(y).atan2((v - mid).dot(x));
            face.sort_unstable_by(|&a, &b| angle(a).total_cmp(&angle(b)));
            for j in 1..face.len() - 1 {
                if (face[j] - face[0]).cross(face[j + 1] - face[0]).dot(n) > 1e-9 {
                    result.push([face[0], face[j], face[j + 1]]);
                }
            }
        }
    }
    result
}

impl CollisionMesh {
    pub(crate) fn begin_platforms(&mut self, vehicles: &[Vehicle], defs: &[Definition]) {
        debug_assert!(self.platforms.is_empty());
        for v in vehicles.iter().filter(|v| v.active()) {
            let d = &defs[v.class];
            if d.platform_faces.is_empty() {
                continue;
            }
            let key = INSTANCE | v.handle;
            let pose = Pose::new(v.pos, v.rot);
            let mut bounds = Aabb::EMPTY;
            let start = self.tris.len();
            self.tris.extend(d.platform_faces.iter().map(|tri| {
                let [a, b, c] = tri.map(|p| pose.point(p));
                bounds.expand_point(a);
                bounds.expand_point(b);
                bounds.expand_point(c);
                CollisionTri {
                    instance: key,
                    ..CollisionTri::new(a, b, c, 0, 0)
                }
            }));
            self.platforms.push(Platform {
                bounds,
                range: start..self.tris.len(),
                key,
                component: Component {
                    pose,
                    center: pose.point(d.inertia.0),
                    linear: v.velocity,
                    angular: v.angular,
                },
                previous: Pose::new(v.previous, v.previous_rot),
            });
        }
    }
    pub(crate) fn end_platforms(&mut self) {
        if let Some(p) = self.platforms.first() {
            self.tris.truncate(p.range.start);
        }
        self.platforms.clear();
    }
}

#[derive(Debug, Default, Clone)]
pub struct Support {
    key: u32,
    velocity: Vec3,
    count: u8,
}
impl Support {
    // character_physics_mode_ground.cpp::update uses surface velocity at
    // the biped origin, including the angular term for turning platforms.
    pub fn begin(
        &mut self,
        world: &CollisionMesh,
        pos: &mut Vec3,
        vel: &mut Vec3,
        r: f32,
        slope: f32,
        standing: bool,
    ) {
        if !standing
            || world.platforms.is_empty()
            || !world
                .platforms
                .iter()
                .any(|p| p.bounds.intersects_sphere(*pos + Vec3::UP * r, r + 0.015))
        {
            *self = Self::default();
            return;
        }
        let mut feet = *pos;
        if let Some(old) = world.platforms.iter().find(|p| p.key == self.key) {
            unsafe {
                h3_ground_carry(&old.previous, &old.component.pose, &mut feet);
            }
        }
        let contact = world.probe_support(feet, r, slope, 0.015, &mut Vec::new());
        let ground = contact.and_then(|(_, key)| world.platforms.iter().find(|p| p.key == key));
        let Some(ground) = ground else {
            *self = Self::default();
            return;
        };
        if self.key != ground.key {
            *self = Self {
                key: ground.key,
                ..Self::default()
            };
        }
        *pos = feet;
        let mut rotation = [Vec3::ZERO; 3];
        unsafe {
            h3_ground_from_mover(
                &ground.component,
                &ground.previous,
                pos,
                &mut self.velocity,
                vel,
                self.count as i32,
                &mut rotation,
            )
        }
        self.count = self.count.saturating_add(1);
    }
    pub fn finish(&self, vel: &mut Vec3) {
        if self.key != 0 {
            unsafe { h3_ground_to_world(vel, &self.velocity) }
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Attachment {
    pub(crate) parent: usize,
    local: Pose,
}

extern "C" {
    fn h3_parent_bind(parent: &Pose, child: &Pose, local: &mut Pose);
    fn h3_parent_pose(parent: &Component, local: &Pose, pose: &mut Pose, velocity: &mut Vec3);
}

impl Attachment {
    pub fn bind(parent: usize, p: &Vehicle, v: &Vehicle) -> Self {
        let home = Pose::new(p.home, p.home_rot);
        let child = Pose::new(v.home, v.home_rot);
        let mut local = child;
        unsafe {
            h3_parent_bind(&home, &child, &mut local);
        }
        Self { parent, local }
    }

    /// The resource names the parent by scenario index, not its runtime
    /// handle, so respawning a parent does not sever the child's link.
    pub fn follow(self, vehicles: &[Vehicle], defs: &[Definition]) -> Option<[Vec3; 4]> {
        let p = vehicles.get(self.parent).filter(|p| p.active())?;
        let parent = Pose::new(p.pos, p.rot);
        let body = Component {
            pose: parent,
            center: parent.point(defs[p.class].inertia.0),
            linear: p.velocity,
            angular: p.angular,
        };
        let mut pose = parent;
        let mut vel = Vec3::ZERO;
        unsafe {
            h3_parent_pose(&body, &self.local, &mut pose, &mut vel);
        }
        let [f, l, u] = pose.basis;
        let rot = Vec3::new(
            f.y.atan2(f.x),
            f.z.atan2((f.x * f.x + f.y * f.y).sqrt()),
            l.z.atan2(u.z),
        );
        Some([pose.position, rot, vel, p.angular])
    }
}
