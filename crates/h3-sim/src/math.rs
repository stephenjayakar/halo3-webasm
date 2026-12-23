use serde::{Deserialize, Serialize};
use std::ops::{Add, AddAssign, Mul, MulAssign, Neg, Sub, SubAssign};

#[repr(C)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Vec3 {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

impl Vec3 {
    pub const ZERO: Self = Self {
        x: 0.0,
        y: 0.0,
        z: 0.0,
    };

    pub const UP: Self = Self {
        x: 0.0,
        y: 0.0,
        z: 1.0,
    };

    #[inline]
    pub const fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }

    #[inline]
    pub fn add(self, rhs: Self) -> Self {
        Self::new(self.x + rhs.x, self.y + rhs.y, self.z + rhs.z)
    }

    #[inline]
    pub fn sub(self, rhs: Self) -> Self {
        Self::new(self.x - rhs.x, self.y - rhs.y, self.z - rhs.z)
    }

    #[inline]
    pub fn scale(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }

    #[inline]
    pub fn dot(self, rhs: Self) -> f32 {
        self.x * rhs.x + self.y * rhs.y + self.z * rhs.z
    }

    #[inline]
    pub fn cross(self, rhs: Self) -> Self {
        Self::new(
            self.y * rhs.z - self.z * rhs.y,
            self.z * rhs.x - self.x * rhs.z,
            self.x * rhs.y - self.y * rhs.x,
        )
    }

    #[inline]
    pub fn len_sq(self) -> f32 {
        self.dot(self)
    }

    #[inline]
    pub fn len(self) -> f32 {
        self.len_sq().sqrt()
    }

    #[inline]
    pub fn normalize_or_zero(self) -> Self {
        let l2 = self.len_sq();
        if !l2.is_finite() || l2 <= 1e-24 {
            Self::ZERO
        } else {
            self.scale(1.0 / l2.sqrt())
        }
    }

    #[inline]
    pub fn dist_sq(self, rhs: Self) -> f32 {
        self.sub(rhs).len_sq()
    }

    #[inline]
    pub fn dist(self, rhs: Self) -> f32 {
        self.dist_sq(rhs).sqrt()
    }

    #[inline]
    pub fn lerp(self, rhs: Self, t: f32) -> Self {
        Self::new(
            self.x + (rhs.x - self.x) * t,
            self.y + (rhs.y - self.y) * t,
            self.z + (rhs.z - self.z) * t,
        )
    }

    #[inline]
    pub fn min(self, rhs: Self) -> Self {
        Self::new(
            self.x.min(rhs.x),
            self.y.min(rhs.y),
            self.z.min(rhs.z),
        )
    }

    #[inline]
    pub fn max(self, rhs: Self) -> Self {
        Self::new(
            self.x.max(rhs.x),
            self.y.max(rhs.y),
            self.z.max(rhs.z),
        )
    }

    #[inline]
    pub fn clamp_len(self, max_len: f32) -> Self {
        let l2 = self.len_sq();
        if l2 > max_len * max_len && l2 > 1e-24 {
            self.scale(max_len / l2.sqrt())
        } else {
            self
        }
    }

    #[inline]
    pub fn xy_len(self) -> f32 {
        (self.x * self.x + self.y * self.y).sqrt()
    }

    #[inline]
    pub fn reflect(self, normal: Self) -> Self {
        self.sub(normal.scale(2.0 * self.dot(normal)))
    }
}

impl Add for Vec3 {
    type Output = Self;
    #[inline]
    fn add(self, rhs: Self) -> Self {
        Vec3::add(self, rhs)
    }
}

impl AddAssign for Vec3 {
    #[inline]
    fn add_assign(&mut self, rhs: Self) {
        *self = Vec3::add(*self, rhs);
    }
}

impl Sub for Vec3 {
    type Output = Self;
    #[inline]
    fn sub(self, rhs: Self) -> Self {
        Vec3::sub(self, rhs)
    }
}

impl SubAssign for Vec3 {
    #[inline]
    fn sub_assign(&mut self, rhs: Self) {
        *self = Vec3::sub(*self, rhs);
    }
}

impl Mul<f32> for Vec3 {
    type Output = Self;
    #[inline]
    fn mul(self, rhs: f32) -> Self {
        self.scale(rhs)
    }
}

impl Mul<Vec3> for f32 {
    type Output = Vec3;
    #[inline]
    fn mul(self, rhs: Vec3) -> Vec3 {
        rhs.scale(self)
    }
}

impl MulAssign<f32> for Vec3 {
    #[inline]
    fn mul_assign(&mut self, rhs: f32) {
        *self = self.scale(rhs);
    }
}

impl Neg for Vec3 {
    type Output = Self;
    #[inline]
    fn neg(self) -> Self {
        Self::new(-self.x, -self.y, -self.z)
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Aabb {
    pub min: Vec3,
    pub max: Vec3,
}

impl Default for Aabb {
    fn default() -> Self {
        Self::EMPTY
    }
}

impl Aabb {
    pub const EMPTY: Self = Self {
        min: Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY),
        max: Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY),
    };

    #[inline]
    pub const fn new(min: Vec3, max: Vec3) -> Self {
        Self { min, max }
    }

    #[inline]
    pub fn expand_point(&mut self, p: Vec3) {
        self.min = self.min.min(p);
        self.max = self.max.max(p);
    }

    #[inline]
    pub fn expand_aabb(&mut self, other: &Self) {
        self.min = self.min.min(other.min);
        self.max = self.max.max(other.max);
    }

    #[inline]
    pub fn center(&self) -> Vec3 {
        (self.min + self.max) * 0.5
    }

    #[inline]
    pub fn intersects_aabb(&self, other: &Self) -> bool {
        self.min.x <= other.max.x
            && self.max.x >= other.min.x
            && self.min.y <= other.max.y
            && self.max.y >= other.min.y
            && self.min.z <= other.max.z
            && self.max.z >= other.min.z
    }

    #[inline]
    pub fn intersects_sphere(&self, center: Vec3, radius: f32) -> bool {
        let cx = center.x.clamp(self.min.x, self.max.x);
        let cy = center.y.clamp(self.min.y, self.max.y);
        let cz = center.z.clamp(self.min.z, self.max.z);
        let dx = center.x - cx;
        let dy = center.y - cy;
        let dz = center.z - cz;
        dx * dx + dy * dy + dz * dz <= radius * radius
    }

    #[inline]
    pub fn ray_intersect(&self, origin: Vec3, inv_dir: Vec3, max_t: f32) -> Option<f32> {
        let mut t_min = 0.0_f32;
        let mut t_max = max_t;

        if inv_dir.x.is_infinite() {
            if origin.x < self.min.x || origin.x > self.max.x {
                return None;
            }
        } else {
            let t1 = (self.min.x - origin.x) * inv_dir.x;
            let t2 = (self.max.x - origin.x) * inv_dir.x;
            t_min = t_min.max(t1.min(t2));
            t_max = t_max.min(t1.max(t2));
            if t_max < t_min {
                return None;
            }
        }

        if inv_dir.y.is_infinite() {
            if origin.y < self.min.y || origin.y > self.max.y {
                return None;
            }
        } else {
            let t1 = (self.min.y - origin.y) * inv_dir.y;
            let t2 = (self.max.y - origin.y) * inv_dir.y;
            t_min = t_min.max(t1.min(t2));
            t_max = t_max.min(t1.max(t2));
            if t_max < t_min {
                return None;
            }
        }

        if inv_dir.z.is_infinite() {
            if origin.z < self.min.z || origin.z > self.max.z {
                return None;
            }
        } else {
            let t1 = (self.min.z - origin.z) * inv_dir.z;
            let t2 = (self.max.z - origin.z) * inv_dir.z;
            t_min = t_min.max(t1.min(t2));
            t_max = t_max.min(t1.max(t2));
            if t_max < t_min {
                return None;
            }
        }

        Some(t_min)
    }
}

#[inline]
pub fn safe_inv_dir(dir: Vec3) -> Vec3 {
    Vec3::new(
        if dir.x.abs() < 1e-12 {
            f32::INFINITY
        } else {
            1.0 / dir.x
        },
        if dir.y.abs() < 1e-12 {
            f32::INFINITY
        } else {
            1.0 / dir.y
        },
        if dir.z.abs() < 1e-12 {
            f32::INFINITY
        } else {
            1.0 / dir.z
        },
    )
}

#[inline]
pub fn yaw_pitch_to_dir(yaw: f32, pitch: f32) -> Vec3 {
    let cp = pitch.cos();
    Vec3::new(cp * yaw.cos(), cp * yaw.sin(), pitch.sin())
}

#[inline]
pub fn dir_to_yaw_pitch(dir: Vec3) -> (f32, f32) {
    let n = dir.normalize_or_zero();
    if n == Vec3::ZERO {
        return (0.0, 0.0);
    }
    let yaw = n.y.atan2(n.x);
    let pitch = n.z.clamp(-1.0, 1.0).asin();
    (yaw, pitch)
}

#[inline]
pub fn closest_point_on_segment(p: Vec3, a: Vec3, b: Vec3) -> Vec3 {
    let ab = b - a;
    let denom = ab.len_sq();
    if denom <= 1e-24 {
        return a;
    }
    let t = ((p - a).dot(ab) / denom).clamp(0.0, 1.0);
    a + ab * t
}

pub fn closest_points_segment_segment(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3) -> (Vec3, Vec3) {
    let d1 = q1 - p1;
    let d2 = q2 - p2;
    let r = p1 - p2;
    let a = d1.dot(d1);
    let e = d2.dot(d2);
    let f = d2.dot(r);

    let (s, t);
    if a <= 1e-12 && e <= 1e-12 {
        return (p1, p2);
    }
    if a <= 1e-12 {
        s = 0.0;
        t = (f / e).clamp(0.0, 1.0);
    } else {
        let c = d1.dot(r);
        if e <= 1e-12 {
            t = 0.0;
            s = (-c / a).clamp(0.0, 1.0);
        } else {
            let b = d1.dot(d2);
            let denom = a * e - b * b;
            let mut s_tmp = if denom != 0.0 {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let mut t_tmp = (b * s_tmp + f) / e;
            if t_tmp < 0.0 {
                t_tmp = 0.0;
                s_tmp = (-c / a).clamp(0.0, 1.0);
            } else if t_tmp > 1.0 {
                t_tmp = 1.0;
                s_tmp = ((b - c) / a).clamp(0.0, 1.0);
            }
            s = s_tmp;
            t = t_tmp;
        }
    }
    (p1 + d1 * s, p2 + d2 * t)
}

pub fn closest_point_on_triangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Vec3 {
    let ab = b - a;
    let ac = c - a;
    let ap = p - a;

    let d1 = ab.dot(ap);
    let d2 = ac.dot(ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return a;
    }

    let bp = p - b;
    let d3 = ab.dot(bp);
    let d4 = ac.dot(bp);
    if d3 >= 0.0 && d4 <= d3 {
        return b;
    }

    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return a + ab * v;
    }

    let cp = p - c;
    let d5 = ab.dot(cp);
    let d6 = ac.dot(cp);
    if d6 >= 0.0 && d5 <= d6 {
        return c;
    }

    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return a + ac * w;
    }

    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return b + (c - b) * w;
    }

    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    a + ab * v + ac * w
}

pub fn ray_triangle_intersect(
    origin: Vec3,
    dir: Vec3,
    a: Vec3,
    b: Vec3,
    c: Vec3,
    max_t: f32,
) -> Option<(f32, Vec3)> {
    let e1 = b - a;
    let e2 = c - a;
    let pvec = dir.cross(e2);
    let det = e1.dot(pvec);
    if det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;
    let tvec = origin - a;
    let u = tvec.dot(pvec) * inv_det;
    if !(-1e-6..=1.0 + 1e-6).contains(&u) {
        return None;
    }
    let qvec = tvec.cross(e1);
    let v = dir.dot(qvec) * inv_det;
    if v < -1e-6 || u + v > 1.0 + 1e-6 {
        return None;
    }
    let t = e2.dot(qvec) * inv_det;
    if t <= 1e-6 || t > max_t {
        return None;
    }
    let mut n = e1.cross(e2).normalize_or_zero();
    if n == Vec3::ZERO {
        return None;
    }
    if n.dot(dir) > 0.0 {
        n = -n;
    }
    Some((t, n))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rng {
    state: u64,
}

impl Rng {
    /// Non-advancing deterministic seed for simulation_build_game_update.
    pub(crate) fn network_seed(&self) -> u32 { self.state as u32 }
    pub fn new(seed: u64) -> Self {
        let state = if seed == 0 {
            0x9E37_79B9_7F4A_7C15
        } else {
            seed
        };
        Self { state }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }

    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        let bits = (self.next_u32() >> 8) as f32;
        bits * (1.0 / 16_777_216.0)
    }

    #[inline]
    pub fn range_f32(&mut self, min: f32, max: f32) -> f32 {
        min + (max - min) * self.next_f32()
    }

    #[inline]
    pub fn range_usize(&mut self, max_exclusive: usize) -> usize {
        if max_exclusive <= 1 {
            return 0;
        }
        (self.next_u64() as usize) % max_exclusive
    }

    pub fn spread_dir(&mut self, dir: Vec3, angle_rad: f32) -> Vec3 {
        let fwd = dir.normalize_or_zero();
        if fwd == Vec3::ZERO || angle_rad <= 0.0 {
            return fwd;
        }
        let ref_up = if fwd.z.abs() < 0.99 {
            Vec3::UP
        } else {
            Vec3::new(1.0, 0.0, 0.0)
        };
        let right = fwd.cross(ref_up).normalize_or_zero();
        let up = right.cross(fwd).normalize_or_zero();

        let cos_max = angle_rad.cos();
        let cos_theta = 1.0 - self.next_f32() * (1.0 - cos_max);
        let sin_theta = (1.0 - cos_theta * cos_theta).max(0.0).sqrt();
        let phi = self.next_f32() * std::f32::consts::TAU;

        (fwd * cos_theta + (right * phi.cos() + up * phi.sin()) * sin_theta).normalize_or_zero()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::{FRAC_PI_2, FRAC_PI_4};

    #[test]
    fn yaw_pitch_roundtrip() {
        let cases = [
            (0.0_f32, 0.0_f32, Vec3::new(1.0, 0.0, 0.0)),
            (FRAC_PI_2, 0.0, Vec3::new(0.0, 1.0, 0.0)),
            (0.0, FRAC_PI_4, Vec3::new(FRAC_PI_4.cos(), 0.0, FRAC_PI_4.sin())),
            (-1.2, 0.5, yaw_pitch_to_dir(-1.2, 0.5)),
        ];
        for (yaw, pitch, expected) in cases {
            let d = yaw_pitch_to_dir(yaw, pitch);
            assert!(d.dist(expected) < 1e-6);
            let (y2, p2) = dir_to_yaw_pitch(d);
            assert!((y2 - yaw).abs() < 1e-5);
            assert!((p2 - pitch).abs() < 1e-5);
        }
    }

    #[test]
    fn ray_triangle_and_aabb_work() {
        let a = Vec3::new(5.0, -1.0, -1.0);
        let b = Vec3::new(5.0, 1.0, -1.0);
        let c = Vec3::new(5.0, 0.0, 2.0);
        let hit = ray_triangle_intersect(Vec3::ZERO, Vec3::new(1.0, 0.0, 0.0), a, b, c, 10.0)
            .expect("should hit");
        assert!((hit.0 - 5.0).abs() < 1e-5);
        assert!((hit.1.x + 1.0).abs() < 1e-5);

        let box_aabb = Aabb::new(Vec3::new(4.0, -1.0, -1.0), Vec3::new(6.0, 1.0, 2.0));
        let inv = safe_inv_dir(Vec3::new(1.0, 0.0, 0.0));
        let t = box_aabb
            .ray_intersect(Vec3::ZERO, inv, 10.0)
            .expect("aabb hit");
        assert!((t - 4.0).abs() < 1e-5);
    }

    #[test]
    fn closest_point_triangle_voronoi() {
        let a = Vec3::new(0.0, 0.0, 0.0);
        let b = Vec3::new(2.0, 0.0, 0.0);
        let c = Vec3::new(0.0, 2.0, 0.0);
        assert!(closest_point_on_triangle(Vec3::new(-1.0, -1.0, 3.0), a, b, c).dist(a) < 1e-6);
        assert!(
            closest_point_on_triangle(Vec3::new(0.5, 0.5, 2.0), a, b, c)
                .dist(Vec3::new(0.5, 0.5, 0.0))
                < 1e-6
        );
        assert!(
            closest_point_on_triangle(Vec3::new(2.0, 2.0, 0.0), a, b, c)
                .dist(Vec3::new(1.0, 1.0, 0.0))
                < 1e-6
        );
    }

    #[test]
    fn rng_spread_within_cone() {
        let mut rng = Rng::new(42);
        let fwd = Vec3::new(1.0, 0.0, 0.0);
        let angle = 0.08;
        for _ in 0..200 {
            let d = rng.spread_dir(fwd, angle);
            assert!((d.len() - 1.0).abs() < 1e-5);
            assert!(d.dot(fwd) >= angle.cos() - 1e-5);
        }
    }
}
