//! Shape contacts at the boundary between Rust collision queries and the
//! source controller in physics/havok_component.cpp. The controller owns the
//! force, eligibility, damping, velocity limits and previous-contact bit.
use crate::data::Field;
use crate::math::{closest_points_segment_segment, Vec3};
use crate::physics::CompiledLift;
use crate::sandbox::{CompiledSandbox, GRAVITY};
use crate::weapons::DeployedEquipment;
use serde::Deserialize;
use serde_json::Value;

extern "C" {
    fn h3_phantom_begin(flags: u32) -> u32;
    fn h3_phantom_update(field: &Force, query: &mut Query) -> bool;
    fn h3_lift_projectile_eligible(flags: u32) -> bool;
    fn h3_lift_equipment_active(tick: i32, activation: i32, duration: f32) -> bool;
}

pub fn projectile_eligible(flags: u32) -> bool {
    unsafe { h3_lift_projectile_eligible(flags) }
}

// s_physics_model_phantom_type in physics_model_definition_types.h followed
// by the resolved marker position and rotation.forward.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Force {
    flags: u32,
    minimum: i8,
    maximum: i8,
    pad6: [u8; 2],
    marker_id: i32,
    alignment_marker: i32,
    pad10: [u8; 8],
    exponent: f32,
    dead_zone: f32,
    radial: f32,
    radial_max: f32,
    centripetal: f32,
    centripetal_max: f32,
    axial: f32,
    axial_max: f32,
    pad38: [u8; 28],
    angular_exponent: f32,
    angular: f32,
    angular_max: f32,
    pad60: [u8; 8],
    marker: Vec3,
    forward: Vec3,
}

impl Force {
    pub fn new(tag: &Value, marker: Vec3, forward: Vec3) -> Self {
        let f = |name: &str| tag[name].as_f64().unwrap_or_default() as f32;
        Self {
            flags: tag["flags"].as_i64().unwrap_or_default() as u32,
            minimum: tag["minimum size"].as_i64().unwrap_or_default() as i8,
            maximum: tag["maximum size"].as_i64().unwrap_or_default() as i8,
            exponent: f("hookes law e"),
            dead_zone: f("linear dead radius"),
            radial: f("center acc"),
            radial_max: f("center max vel"),
            centripetal: f("axis acc"),
            centripetal_max: f("axis max vel"),
            axial: f("direction acc"),
            axial_max: f("direction max vel"),
            angular_exponent: f("alignment hookes law e"),
            angular: f("alignment acc"),
            angular_max: f("alignment max vel"),
            marker,
            forward,
            ..Default::default()
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Query {
    pub velocity: Vec3,
    center: Vec3,
    mass: f32,
    gravity: f32,
    kind: i32,
    size: i32,
    player: i32,
    rigid_body: i32,
    pub flags: u32,
    damage_flags: u32,
    tick: i32,
    accelerated: i32,
    maximum_scale: f32,
}
const _: () = assert!(size_of::<Query>() == 68 && size_of::<Force>() == 128);
impl Query {
    pub fn new(center: Vec3, velocity: Vec3, kind: i32, flags: u32) -> Self {
        Self {
            center,
            velocity,
            kind,
            gravity: GRAVITY,
            flags: unsafe { h3_phantom_begin(flags) },
            player: if kind == 0 { 0 } else { -1 },
            rigid_body: -1,
            ..Default::default()
        }
    }
    pub fn rigid(mut self, size: i32, mass: f32, dead: bool) -> Self {
        self.rigid_body = 0;
        self.size = size;
        self.mass = mass;
        if dead {
            self.damage_flags = 4;
        }
        self
    }
    pub fn accelerated(&self) -> bool {
        self.accelerated != 0
    }
    pub fn push(&mut self, field: &Force) -> bool {
        unsafe { h3_phantom_update(field, self) }
    }
    pub fn apply(&mut self, body: Capsule, lifts: &[CompiledLift], portable: &[Device]) {
        for lift in lifts {
            for f in &lift.fields {
                if f.intersects(body) {
                    self.push(&f.force);
                }
            }
        }
        for device in portable {
            self.apply_device(body, device);
        }
    }
    pub fn apply_device(&mut self, body: Capsule, device: &Device) {
        let area = device.area;
        let (p, q) = closest_points_segment_segment(body.a, body.b, area.a, area.b);
        if p.dist_sq(q) <= (area.radius + body.radius).powi(2) {
            self.push(&device.force);
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Capsule {
    pub a: Vec3,
    pub b: Vec3,
    pub radius: f32,
}
impl Capsule {
    pub fn sphere(center: Vec3, radius: f32) -> Self {
        Self {
            a: center,
            b: center,
            radius,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Device {
    pub(crate) area: Capsule,
    pub(crate) force: Force,
}
impl Device {
    pub fn parse(row: &Value) -> Result<Option<Self>, String> {
        let Some(v) = row.get("lift_volume") else {
            return Ok(None);
        };
        #[derive(Deserialize)]
        struct Local {
            marker: Vec3,
            forward: Vec3,
            #[serde(flatten)]
            area: Capsule,
        }
        let local: Local = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
        let p = &row["physics"]["phantom types"][0];
        if !p.is_object() {
            return Err("missing portable lift phantom type".into());
        }
        Ok(Some(Self {
            area: local.area,
            force: Force::new(p, local.marker, local.forward),
        }))
    }
    pub fn active(e: &DeployedEquipment, sb: &CompiledSandbox, tick: u32) -> Option<Self> {
        let mut field = sb.equipment[e.equip_idx].lift?;
        if !e.alive
            || !unsafe { h3_lift_equipment_active(tick as i32, e.activation_tick, e.arm_time) }
        {
            return None;
        }
        // Same rigid frame as DeployedEquipment::damage_proxy. This host
        // keeps deployed items upright and supplies their yaw and position.
        let vector = |v: Vec3| e.forward * v.x + Vec3::UP.cross(e.forward) * v.y + Vec3::UP * v.z;
        field.area.a = e.pos + vector(field.area.a);
        field.area.b = e.pos + vector(field.area.b);
        field.force.marker = e.pos + vector(field.force.marker);
        field.force.forward = vector(field.force.forward);
        Some(field)
    }
}

// The console uses get_closest_points on a Havok shape phantom. Rust
// character and projectile queries run before the browser Havok step. Use
// the collision mesh's segment/triangle distance for the corresponding
// capsule vs rounded box or packed convex vertices in phmo local space.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Geometry {
    pub radius: f32,
    #[serde(default)]
    pub vertices: Vec<Vec3>,
    #[serde(default)]
    pub triangles: Vec<[u8; 3]>,
}

impl Geometry {
    pub fn compile(f: &Field) -> Self {
        if f.kind == "polyhedra" {
            return f.geometry.clone();
        }
        let e = f.derived_world.half_extents;
        let vertices = (0..8)
            .map(|i| {
                Vec3::new(
                    if i & 1 != 0 { e.x } else { -e.x },
                    if i & 2 != 0 { e.y } else { -e.y },
                    if i & 4 != 0 { e.z } else { -e.z },
                )
            })
            .collect();
        let mut triangles = Vec::with_capacity(12);
        for (a, b, c) in [(1, 2, 4), (2, 4, 1), (4, 1, 2)] {
            for o in [0, c] {
                triangles.push([o, o + a, o + b]);
                triangles.push([o + a, o + a + b, o + b]);
            }
        }
        Self {
            radius: f.geometry.radius,
            vertices,
            triangles,
        }
    }
    pub fn valid(&self) -> bool {
        self.radius >= 0.
            && self.radius.is_finite()
            && self
                .triangles
                .iter()
                .flatten()
                .all(|&i| (i as usize) < self.vertices.len())
    }
}

impl crate::physics::CompiledLiftField {
    pub fn intersects(&self, capsule: Capsule) -> bool {
        let r = capsule.radius + self.geometry.radius;
        let local = |v: Vec3| {
            Vec3::new(
                v.dot(self.axes[0]),
                v.dot(self.axes[1]),
                v.dot(self.axes[2]),
            )
        };
        let a = local(capsule.a - self.center);
        let b = local(capsule.b - self.center);
        let e = self.half_extents;
        let outside = |x: f32, y: f32, extent: f32| x.min(y) > extent + r || x.max(y) < -extent - r;
        if outside(a.x, b.x, e.x) || outside(a.y, b.y, e.y) || outside(a.z, b.z, e.z) {
            return false;
        }
        if self.contains_point(capsule.a, 0.) || self.contains_point(capsule.b, 0.) {
            return true;
        }
        let (a, b) = if self.is_polyhedron {
            (
                local(capsule.a - self.lift_pos),
                local(capsule.b - self.lift_pos),
            )
        } else {
            (a, b)
        };
        self.geometry.triangles.iter().any(|t| {
            let [p, q, s] = t.map(|i| self.geometry.vertices[i as usize]);
            let normal = (q - p).cross(s - p).normalize_or_zero();
            let (u, v) = crate::bvh::closest_pair_segment_triangle(a, b, p, q, s, normal);
            u.dist_sq(v) <= r * r
        })
    }
}
