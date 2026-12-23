use serde::{Deserialize, Serialize};

use crate::math::{
    closest_point_on_triangle, closest_points_segment_segment, ray_triangle_intersect,
    safe_inv_dir, Aabb, Vec3,
};

pub const TRI_FLAG_SOLID: u16 = 1;
pub const TRI_FLAG_GLASS: u16 = 2;
pub const TRI_FLAG_KILL: u16 = 4;
pub const TRI_FLAG_ONE_WAY: u16 = 8;
pub const TRI_FLAG_DISABLED: u16 = 16;
/// A .coll surface with only phantom physics, e.g. a Covenant shield door.
/// The Havok solid mesh and character sweeps exclude it, projectile tests use it.
pub const TRI_FLAG_SHIELD: u16 = 32;

#[derive(Copy, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CollisionTri {
    /// H3C1 instance id, zero for the base structure.
    #[serde(default)]
    pub instance: u32,
    pub a: Vec3,
    pub b: Vec3,
    pub c: Vec3,
    pub normal: Vec3,
    pub material_id: u16,
    pub flags: u16,
}

impl CollisionTri {
    pub fn new(a: Vec3, b: Vec3, c: Vec3, material_id: u16, flags: u16) -> Self {
        let normal = (b - a).cross(c - a).normalize_or_zero();
        Self {
            instance: 0,
            a,
            b,
            c,
            normal,
            material_id,
            flags,
        }
    }

    #[inline]
    pub fn bounds(&self) -> Aabb {
        let mut box3 = Aabb::EMPTY;
        box3.expand_point(self.a);
        box3.expand_point(self.b);
        box3.expand_point(self.c);
        box3
    }

    #[inline]
    pub fn centroid(&self) -> Vec3 {
        (self.a + self.b + self.c) * (1.0 / 3.0)
    }
}

#[inline]
fn query_hits_surface(flags: u16, query: u32) -> bool {
    is_collidable_flags(flags) || (query == 8
        && flags & (TRI_FLAG_DISABLED | TRI_FLAG_SHIELD) == TRI_FLAG_SHIELD)
}

#[inline]
pub(crate) fn is_collidable_flags(flags: u16) -> bool {
    flags & TRI_FLAG_DISABLED == 0
        && (flags == 0 || (flags & (TRI_FLAG_SOLID | TRI_FLAG_GLASS | TRI_FLAG_ONE_WAY)) != 0)
}

#[derive(Copy, Clone, Debug, Serialize, Deserialize)]
pub struct BvhNode {
    pub bounds: Aabb,
    pub left: u32,
    pub right: u32,
    pub first: u32,
    pub count: u32,
}

impl BvhNode {
    #[inline]
    pub fn is_leaf(&self) -> bool {
        self.count > 0
    }
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct RaycastHit {
    pub t: f32,
    pub pos: Vec3,
    pub normal: Vec3,
    pub material_id: u16,
    pub tri_idx: u32,
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CapsuleMoveResult {
    pub feet: Vec3,
    pub vel: Vec3,
    pub grounded: bool,
    pub ground_normal: Vec3,
    pub hit_wall: bool,
    pub hit_ceiling: bool,
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct SphereBounceResult {
    pub pos: Vec3,
    pub vel: Vec3,
    pub hit: bool,
    pub hit_pos: Vec3,
    pub hit_normal: Vec3,
    pub material_id: u16,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CollisionMesh {
    #[serde(skip)]
    pub(crate) platforms: Vec<crate::moving_ground::Platform>,
    #[serde(skip)]
    pub dynamic: Vec<crate::rigid::Proxy>,
    #[serde(skip)]
    pub corpses: Vec<crate::corpse_response::CorpseRecord>,
    pub nodes: Vec<BvhNode>,
    pub tris: Vec<CollisionTri>,
}

impl CollisionMesh {
    pub fn empty() -> Self {
        Self {
            nodes: Vec::new(),
            tris: Vec::new(),
            dynamic: Vec::new(),
            corpses: Vec::new(),
            platforms: Vec::new(),
        }
    }

    pub fn new(raw_tris: Vec<CollisionTri>) -> Self {
        let mut tris: Vec<CollisionTri> = raw_tris
            .into_iter()
            .filter_map(|mut t| {
                let cross = (t.b - t.a).cross(t.c - t.a);
                let area_sq_x4 = cross.len_sq();
                if !area_sq_x4.is_finite() || area_sq_x4 < 4.0e-16 {
                    return None;
                }
                if t.normal.len_sq() < 1e-12 {
                    t.normal = cross.scale(1.0 / area_sq_x4.sqrt());
                } else {
                    t.normal = t.normal.normalize_or_zero();
                }
                Some(t)
            })
            .collect();

        if tris.is_empty() {
            return Self::empty();
        }

        let tri_count = tris.len();
        let mut nodes = Vec::with_capacity(tri_count * 2);
        nodes.push(BvhNode {
            bounds: Aabb::EMPTY,
            left: 0,
            right: 0,
            first: 0,
            count: tri_count as u32,
        });
        Self::subdivide(&mut nodes, &mut tris, 0);
        Self {
            nodes,
            tris,
            dynamic: Vec::new(),
            corpses: Vec::new(),
            platforms: Vec::new(),
        }
    }

    fn subdivide(nodes: &mut Vec<BvhNode>, tris: &mut [CollisionTri], node_idx: usize) {
        let first = nodes[node_idx].first as usize;
        let count = nodes[node_idx].count as usize;

        let mut bounds = Aabb::EMPTY;
        let mut centroid_bounds = Aabb::EMPTY;
        for tri in &tris[first..first + count] {
            bounds.expand_aabb(&tri.bounds());
            centroid_bounds.expand_point(tri.centroid());
        }
        nodes[node_idx].bounds = bounds;

        if count <= 4 {
            return;
        }

        let extent = centroid_bounds.max - centroid_bounds.min;
        if extent.x.max(extent.y).max(extent.z) < 1e-6 {
            return;
        }

        const BINS: usize = 8;
        let mut best_axis = 0usize;
        let mut best_pos = 0.0f32;
        let mut best_cost = f32::INFINITY;

        for axis in 0..3 {
            let min_c = match axis {
                0 => centroid_bounds.min.x,
                1 => centroid_bounds.min.y,
                _ => centroid_bounds.min.z,
            };
            let max_c = match axis {
                0 => centroid_bounds.max.x,
                1 => centroid_bounds.max.y,
                _ => centroid_bounds.max.z,
            };
            let span = max_c - min_c;
            if span < 1e-6 {
                continue;
            }

            let mut bin_bounds = [Aabb::EMPTY; BINS];
            let mut bin_counts = [0usize; BINS];
            let scale = BINS as f32 / span;

            for tri in &tris[first..first + count] {
                let c = tri.centroid();
                let cv = match axis {
                    0 => c.x,
                    1 => c.y,
                    _ => c.z,
                };
                let b = (((cv - min_c) * scale) as usize).min(BINS - 1);
                bin_counts[b] += 1;
                bin_bounds[b].expand_aabb(&tri.bounds());
            }

            let mut left_area = [0.0f32; BINS - 1];
            let mut left_cnt = [0usize; BINS - 1];
            let mut acc_box = Aabb::EMPTY;
            let mut acc_cnt = 0usize;
            for i in 0..(BINS - 1) {
                acc_cnt += bin_counts[i];
                if bin_counts[i] > 0 {
                    acc_box.expand_aabb(&bin_bounds[i]);
                }
                left_cnt[i] = acc_cnt;
                left_area[i] = surface_area(&acc_box);
            }

            let mut right_area = [0.0f32; BINS - 1];
            let mut right_cnt = [0usize; BINS - 1];
            acc_box = Aabb::EMPTY;
            acc_cnt = 0;
            for i in (1..BINS).rev() {
                acc_cnt += bin_counts[i];
                if bin_counts[i] > 0 {
                    acc_box.expand_aabb(&bin_bounds[i]);
                }
                right_cnt[i - 1] = acc_cnt;
                right_area[i - 1] = surface_area(&acc_box);
            }

            for i in 0..(BINS - 1) {
                if left_cnt[i] == 0 || right_cnt[i] == 0 {
                    continue;
                }
                let cost = left_cnt[i] as f32 * left_area[i] + right_cnt[i] as f32 * right_area[i];
                if cost < best_cost {
                    best_cost = cost;
                    best_axis = axis;
                    best_pos = min_c + (i + 1) as f32 * (span / BINS as f32);
                }
            }
        }

        let mid_offset = if best_cost.is_finite() {
            partition_tris(&mut tris[first..first + count], best_axis, best_pos)
        } else {
            0
        };

        let split_offset = if mid_offset == 0 || mid_offset == count {
            let axis = if extent.x >= extent.y && extent.x >= extent.z {
                0
            } else if extent.y >= extent.z {
                1
            } else {
                2
            };
            let slice = &mut tris[first..first + count];
            let half = count / 2;
            slice.select_nth_unstable_by(half, |a, b| {
                let ca = axis_val(a.centroid(), axis);
                let cb = axis_val(b.centroid(), axis);
                ca.total_cmp(&cb)
            });
            half
        } else {
            mid_offset
        };

        if split_offset == 0 || split_offset == count {
            return;
        }

        let left_idx = nodes.len() as u32;
        nodes.push(BvhNode {
            bounds: Aabb::EMPTY,
            left: 0,
            right: 0,
            first: first as u32,
            count: split_offset as u32,
        });
        let right_idx = nodes.len() as u32;
        nodes.push(BvhNode {
            bounds: Aabb::EMPTY,
            left: 0,
            right: 0,
            first: (first + split_offset) as u32,
            count: (count - split_offset) as u32,
        });

        nodes[node_idx].left = left_idx;
        nodes[node_idx].right = right_idx;
        nodes[node_idx].count = 0;

        Self::subdivide(nodes, tris, left_idx as usize);
        Self::subdivide(nodes, tris, right_idx as usize);
    }

    pub fn raycast(&self, origin: Vec3, dir: Vec3, max_t: f32) -> Option<RaycastHit> {
        self.cast_filtered(origin, dir, max_t, 0)
    }

    /// collision_bsp.cpp skips invisible player-blocking faces on projectile
    /// and visibility queries. Floor probes and character sweeps retain them.
    pub fn projectile_ray(&self, origin: Vec3, dir: Vec3, max_t: f32) -> Option<RaycastHit> {
        self.cast_filtered(origin, dir, max_t, 8)
    }

    /// observer_get_collision_flags adds 0x100000 to
    /// k_collision_test_structure_and_water (collisions.cpp). Like the
    /// native offset probes, ignore invisible player-only surfaces.
    pub fn observer_ray(&self, origin: Vec3, dir: Vec3, max_t: f32) -> Option<RaycastHit> {
        self.cast_filtered(origin, dir, max_t, 0x10080b)
    }

    fn cast_filtered(&self, origin: Vec3, dir: Vec3, max_t: f32, query: u32) -> Option<RaycastHit> {
        if self.nodes.is_empty() || max_t <= 0.0 {
            return None;
        }
        let d = dir.normalize_or_zero();
        if d == Vec3::ZERO {
            return None;
        }
        let inv_dir = safe_inv_dir(d);
        if self.nodes[0]
            .bounds
            .ray_intersect(origin, inv_dir, max_t)
            .is_none()
        {
            return None;
        }

        let mut best_t = max_t;
        let mut best_hit: Option<RaycastHit> = None;

        let mut stack = [0u32; 64];
        let mut sp = 1usize;
        stack[0] = 0;

        while sp > 0 {
            sp -= 1;
            let node = &self.nodes[stack[sp] as usize];
            if node.bounds.ray_intersect(origin, inv_dir, best_t).is_none() {
                continue;
            }

            if node.is_leaf() {
                let start = node.first as usize;
                let end = start + node.count as usize;
                for i in start..end {
                    let tri = &self.tris[i];
                    if !query_hits_surface(tri.flags, query)
                        || !crate::source::collision_surface(tri.flags, query)
                    {
                        continue;
                    }
                    if (tri.flags & TRI_FLAG_ONE_WAY) != 0 && tri.normal.dot(d) >= 0.0 {
                        continue;
                    }
                    if let Some((t, normal)) =
                        ray_triangle_intersect(origin, d, tri.a, tri.b, tri.c, best_t)
                    {
                        if t < best_t {
                            best_t = t;
                            best_hit = Some(RaycastHit {
                                t,
                                pos: origin + d * t,
                                normal,
                                material_id: tri.material_id,
                                tri_idx: i as u32,
                            });
                        }
                    }
                }
            } else {
                let tl = self.nodes[node.left as usize]
                    .bounds
                    .ray_intersect(origin, inv_dir, best_t);
                let tr = self.nodes[node.right as usize]
                    .bounds
                    .ray_intersect(origin, inv_dir, best_t);

                match (tl, tr) {
                    (Some(dl), Some(dr)) => {
                        if sp + 2 <= stack.len() {
                            if dl <= dr {
                                stack[sp] = node.right;
                                stack[sp + 1] = node.left;
                            } else {
                                stack[sp] = node.left;
                                stack[sp + 1] = node.right;
                            }
                            sp += 2;
                        }
                    }
                    (Some(_), None) => {
                        if sp < stack.len() {
                            stack[sp] = node.left;
                            sp += 1;
                        }
                    }
                    (None, Some(_)) => {
                        if sp < stack.len() {
                            stack[sp] = node.right;
                            sp += 1;
                        }
                    }
                    (None, None) => {}
                }
            }
        }

        best_hit
    }

    pub fn has_los(&self, from: Vec3, to: Vec3) -> bool {
        if self.nodes.is_empty() {
            return true;
        }
        let delta = to - from;
        let dist = delta.len();
        if dist <= 1e-5 {
            return true;
        }
        let d = delta * (1.0 / dist);
        let max_t = dist - 1e-4;
        if max_t <= 1e-6 {
            return true;
        }
        let inv_dir = safe_inv_dir(d);
        if self.nodes[0]
            .bounds
            .ray_intersect(from, inv_dir, max_t)
            .is_none()
        {
            return true;
        }

        let mut stack = [0u32; 64];
        let mut sp = 1usize;
        stack[0] = 0;

        while sp > 0 {
            sp -= 1;
            let node = &self.nodes[stack[sp] as usize];
            if node.bounds.ray_intersect(from, inv_dir, max_t).is_none() {
                continue;
            }
            if node.is_leaf() {
                let start = node.first as usize;
                let end = start + node.count as usize;
                for tri in &self.tris[start..end] {
                    if !query_hits_surface(tri.flags, 8)
                        || !crate::source::collision_surface(tri.flags, 8)
                    {
                        continue;
                    }
                    if (tri.flags & TRI_FLAG_ONE_WAY) != 0 && tri.normal.dot(d) >= 0.0 {
                        continue;
                    }
                    if ray_triangle_intersect(from, d, tri.a, tri.b, tri.c, max_t).is_some() {
                        return false;
                    }
                }
            } else {
                if sp < stack.len() {
                    stack[sp] = node.left;
                    sp += 1;
                }
                if sp < stack.len() {
                    stack[sp] = node.right;
                    sp += 1;
                }
            }
        }
        true
    }

    pub fn sphere_query(&self, center: Vec3, radius: f32, out: &mut Vec<u32>) {
        out.clear();
        if radius < 0.0 { return; }
        for p in &self.platforms {
            if p.bounds.intersects_sphere(center, radius) {
                for i in p.range.clone() {
                    if self.tris[i].bounds().intersects_sphere(center, radius) {
                        out.push(i as u32);
                    }
                }
            }
        }
        if self.nodes.is_empty() {
            return;
        }
        let mut stack = [0u32; 64];
        let mut sp = 1usize;
        stack[0] = 0;

        while sp > 0 {
            sp -= 1;
            let node = &self.nodes[stack[sp] as usize];
            if !node.bounds.intersects_sphere(center, radius) {
                continue;
            }
            if node.is_leaf() {
                let start = node.first as usize;
                let end = start + node.count as usize;
                for i in start..end {
                    if is_collidable_flags(self.tris[i].flags)
                        && self.tris[i].bounds().intersects_sphere(center, radius)
                    {
                        out.push(i as u32);
                    }
                }
            } else {
                if sp < stack.len() {
                    stack[sp] = node.left;
                    sp += 1;
                }
                if sp < stack.len() {
                    stack[sp] = node.right;
                    sp += 1;
                }
            }
        }
    }

    pub fn ground_height_below(&self, pos: Vec3, max_drop: f32) -> Option<(f32, Vec3)> {
        let origin = Vec3::new(pos.x, pos.y, pos.z + 0.01);
        self.raycast(origin, Vec3::new(0.0, 0.0, -1.0), max_drop + 0.01)
            .map(|h| (h.pos.z, h.normal))
    }

    /// Shape-change query from character_physics.cpp::update. Preserve the
    /// original capsule axis, test a narrower convex radius, and raise the
    /// test transform by one Havok minimum radius (physics/havok.cpp).
    /// Our triangle solver has no persistent Havok contacts. Also retain
    /// full-radius clearance for the new upper cap against an overhang,
    /// without treating an existing lateral contact as a low ceiling.
    pub(crate) fn can_stand_at(
        &self,
        feet: Vec3,
        radius: f32,
        height: f32,
        scratch: &mut Vec<u32>,
    ) -> bool {
        const MIN_RADIUS: f32 = 0.0328;
        let clearance = (radius - 2.0 * MIN_RADIUS).max(MIN_RADIUS);
        let head = feet + Vec3::UP * (height - radius);
        let lo = feet + Vec3::UP * (radius + MIN_RADIUS);
        let hi = head + Vec3::UP * MIN_RADIUS;
        self.sphere_query((lo + hi) * 0.5, height * 0.5 + MIN_RADIUS, scratch);
        for &idx in scratch.iter() {
            let tri = &self.tris[idx as usize];
            if !is_collidable_flags(tri.flags)
                || (tri.flags & TRI_FLAG_ONE_WAY != 0
                    && (lo - tri.a).dot(tri.normal) < -radius * 0.25)
            {
                continue;
            }
            let (p, q) = closest_pair_segment_triangle(lo, hi, tri.a, tri.b, tri.c, tri.normal);
            if p.dist_sq(q) < clearance * clearance {
                return false;
            }
            let near = closest_point_on_triangle(head, tri.a, tri.b, tri.c);
            if near.z > head.z + 1e-5 && head.dist_sq(near) < (radius - 1e-5).powi(2) {
                return false;
            }
        }
        true
    }

    // Narrow-phase counterpart of the character shape cast. At a pinch
    // between two opposing contacts, alternating projections can leave
    // the last correction inside the other face. Never accept that point
    // over a known clear start. Only needed when projection fails to settle.
    pub(crate) fn overlaps_capsule(
        &self,
        feet: Vec3,
        radius: f32,
        height: f32,
        scratch: &mut Vec<u32>,
    ) -> bool {
        self.capsule_depth(feet, radius, height, scratch) > 2e-5
    }

    fn capsule_depth(&self, feet: Vec3, radius: f32, height: f32, scratch: &mut Vec<u32>) -> f32 {
        let a = feet + Vec3::UP * radius;
        let b = a + Vec3::UP * (height - 2.0 * radius).max(0.0);
        self.sphere_query((a + b) * 0.5, height.max(2.0 * radius) * 0.5, scratch);
        let mut min_sq = radius * radius;
        for &idx in scratch.iter() {
            let tri = &self.tris[idx as usize];
            if tri.flags & TRI_FLAG_ONE_WAY != 0 && (a - tri.a).dot(tri.normal) < -radius * 0.25 {
                continue;
            }
            let (p, q) = closest_pair_segment_triangle(a, b, tri.a, tri.b, tri.c, tri.normal);
            min_sq = min_sq.min(p.dist_sq(q));
        }
        radius - min_sq.sqrt()
    }

    /// Vertical support cast for the step portion of the browser character
    /// controller. A free slide along a riser on the way down can undo the
    /// entire horizontal movement. Test the actual tread height and slope,
    /// keeping the proposed horizontal position through the descent.
    fn step_landing(
        &self,
        raised: Vec3,
        drop: f32,
        max_tread_z: f32,
        radius: f32,
        max_slope_cos: f32,
        scratch: &mut Vec<u32>,
    ) -> Option<(Vec3, Vec3)> {
        let top = raised + Vec3::UP * radius;
        let bottom = top - Vec3::UP * drop;
        let mut highest = bottom.z;
        let mut result = None;
        self.sphere_query((top + bottom) * 0.5, radius + drop * 0.5 + 1e-4, scratch);
        for &idx in scratch.iter() {
            let tri = &self.tris[idx as usize];
            if tri.normal.z.abs() < max_slope_cos
                || (tri.flags & TRI_FLAG_ONE_WAY != 0 && tri.normal.z <= 0.0)
            {
                continue;
            }
            let (p, q) =
                closest_pair_segment_triangle(bottom, top, tri.a, tri.b, tri.c, tri.normal);
            if p.dist_sq(q) >= radius * radius || q.z > max_tread_z + 1e-4 {
                continue;
            }
            // Squared distance to a triangle is convex along a segment.
            // Above its minimum there is one first contact when descending.
            let (mut lo, mut hi) = (p.z, top.z);
            for _ in 0..14 {
                let mid = Vec3::new(top.x, top.y, (lo + hi) * 0.5);
                let near = closest_point_on_triangle(mid, tri.a, tri.b, tri.c);
                if mid.dist_sq(near) < radius * radius {
                    lo = mid.z;
                } else {
                    hi = mid.z;
                }
            }
            if hi <= highest {
                continue;
            }
            let center = Vec3::new(top.x, top.y, hi);
            let near = closest_point_on_triangle(center, tri.a, tri.b, tri.c);
            if near.z > max_tread_z + 1e-4 || near.z >= hi {
                continue;
            }
            highest = hi;
            let normal = if tri.normal.z < 0.0 {
                -tri.normal
            } else {
                tri.normal
            };
            result = Some((Vec3::new(top.x, top.y, hi - radius + 1e-5), normal));
        }
        result
    }

    pub fn resolve_capsule(
        &self,
        feet: Vec3,
        vel: Vec3,
        radius: f32,
        height: f32,
        max_slope_cos: f32,
        step_height: f32,
    ) -> CapsuleMoveResult {
        if self.nodes.is_empty() {
            return CapsuleMoveResult {
                feet: feet + vel,
                vel,
                grounded: false,
                ground_normal: Vec3::UP,
                hit_wall: false,
                hit_ceiling: false,
            };
        }

        let mut scratch = Vec::with_capacity(32);
        let normal_res =
            self.resolve_capsule_core(feet, vel, radius, height, max_slope_cos, &mut scratch);

        if step_height > 0.0
            && normal_res.hit_wall
            && vel.xy_len() > 1e-6
            && (normal_res.grounded
                || self.probe_ground(feet, radius, max_slope_cos, 0.03, &mut scratch).is_some()
                // While climbing slowly the leading cap is on the rim of
                // the tread. Its radial normal can still point at the wall.
                || self.step_landing(feet+Vec3::UP*0.001, 0.002, feet.z+step_height,
                    radius,max_slope_cos,&mut scratch).is_some())
        {
            let up_res = self.resolve_capsule_core(
                feet,
                Vec3::new(0.0, 0.0, step_height),
                radius,
                height,
                max_slope_cos,
                &mut scratch,
            );
            let actual_up = up_res.feet.z - feet.z;
            if actual_up > 1e-4 {
                let fwd_vel = Vec3::new(vel.x, vel.y, vel.z.max(0.0));
                let fwd_res = self.resolve_capsule_core(
                    up_res.feet,
                    fwd_vel,
                    radius,
                    height,
                    max_slope_cos,
                    &mut scratch,
                );
                let drop_dist = actual_up + (-vel.z).max(0.0) + 0.02;
                let along = Vec3::new(vel.x, vel.y, 0.).normalize_or_zero();
                let gain = (fwd_res.feet - normal_res.feet).dot(along);
                if gain > 1e-4 {
                    if let Some((landing, normal)) = self.step_landing(
                        fwd_res.feet,
                        drop_dist,
                        feet.z + step_height,
                        radius,
                        max_slope_cos,
                        &mut scratch,
                    ) {
                        let dz = landing.z - feet.z;
                        if dz <= step_height + 1e-4
                            && dz >= -0.05
                            && !self.overlaps_capsule(landing, radius, height, &mut scratch)
                        {
                            return CapsuleMoveResult {
                                feet: landing,
                                vel: Vec3::new(fwd_res.vel.x, fwd_res.vel.y, 0.0),
                                grounded: true,
                                ground_normal: normal,
                                hit_wall: fwd_res.hit_wall,
                                hit_ceiling: up_res.hit_ceiling || fwd_res.hit_ceiling,
                            };
                        }
                    }
                }
            }
        }

        normal_res
    }

    fn resolve_capsule_core(
        &self,
        feet: Vec3,
        vel: Vec3,
        radius: f32,
        height: f32,
        max_slope_cos: f32,
        scratch: &mut Vec<u32>,
    ) -> CapsuleMoveResult {
        let max_step = (radius * 0.45).max(0.02);
        let disp_len = vel.len();
        let substeps = if disp_len > max_step {
            ((disp_len / max_step).ceil() as usize).clamp(1, 64)
        } else {
            1
        };

        let seg_span = (height - 2.0 * radius).max(0.0);
        let query_r = seg_span * 0.5 + radius + 0.05;

        let mut cur_feet = feet;
        let mut cur_vel = vel;
        let mut grounded = false;
        let mut ground_normal = Vec3::UP;
        let mut hit_wall = false;
        let mut hit_ceiling = false;

        for _ in 0..substeps {
            let start = cur_feet;
            cur_feet += cur_vel * (1.0 / substeps as f32);

            for pass in 0..6 {
                let p0 = cur_feet + Vec3::new(0.0, 0.0, radius);
                let p1 = p0 + Vec3::new(0.0, 0.0, seg_span);
                let mid = (p0 + p1) * 0.5;
                self.sphere_query(mid, query_r, scratch);

                let mut best_pen = 0.0f32;
                let mut best_walkable = false;
                let mut best_normal = Vec3::ZERO;
                let mut best_is_interior = false;

                for &tri_idx in scratch.iter() {
                    let tri = &self.tris[tri_idx as usize];
                    if !is_collidable_flags(tri.flags) {
                        continue;
                    }
                    if (tri.flags & TRI_FLAG_ONE_WAY) != 0
                        && (p0 - tri.a).dot(tri.normal) < -radius * 0.25
                    {
                        continue;
                    }

                    let (seg_pt, tri_pt) =
                        closest_pair_segment_triangle(p0, p1, tri.a, tri.b, tri.c, tri.normal);
                    let delta = seg_pt - tri_pt;
                    let dist_sq = delta.len_sq();
                    if dist_sq >= radius * radius {
                        continue;
                    }

                    let (n, dist) = if dist_sq > 1e-10 {
                        let d = dist_sq.sqrt();
                        (delta * (1.0 / d), d)
                    } else {
                        let n = if (tri.flags & TRI_FLAG_ONE_WAY) != 0
                            || cur_vel.dot(tri.normal) <= 0.0
                        {
                            tri.normal
                        } else {
                            -tri.normal
                        };
                        (n, 0.0)
                    };

                    let pen = radius - dist;
                    let is_walkable = n.z >= max_slope_cos;
                    let is_interior = n.dot(tri.normal).abs() > 0.99;

                    let better = if is_walkable != best_walkable {
                        is_walkable
                    } else if is_interior != best_is_interior && (pen - best_pen).abs() < 0.02 {
                        is_interior
                    } else {
                        pen > best_pen
                    };

                    if better {
                        best_pen = pen;
                        best_walkable = is_walkable;
                        best_normal = n;
                        best_is_interior = is_interior;
                    }
                }

                if best_pen <= 1e-5 || best_normal == Vec3::ZERO {
                    break;
                }

                cur_feet += best_normal * (best_pen + 1e-5);
                let vn = cur_vel.dot(best_normal);
                if vn < 0.0 {
                    cur_vel -= best_normal * vn;
                }

                if best_normal.z >= max_slope_cos {
                    grounded = true;
                    ground_normal = best_normal;
                } else if best_normal.z <= -0.5 {
                    hit_ceiling = true;
                } else {
                    hit_wall = true;
                }

                if pass == 5 {
                    let depth = self.capsule_depth(cur_feet, radius, height, scratch);
                    if depth <= 2e-5 {
                        break;
                    }
                    let tolerance = self.capsule_depth(start, radius, height, scratch).max(2e-5);
                    if depth <= tolerance {
                        break;
                    }
                    // This is the exceptional case of the browser BVH
                    // adapter for Havok's continuous collision contacts.
                    let (mut clear, mut blocked) = (start, cur_feet);
                    for _ in 0..13 {
                        let mid = (clear + blocked) * 0.5;
                        if self.capsule_depth(mid, radius, height, scratch) > tolerance {
                            blocked = mid;
                        } else {
                            clear = mid;
                        }
                    }
                    cur_feet = clear;
                    cur_vel = (clear - start) * (substeps as f32);
                }
            }
        }

        if !grounded {
            if let Some(gn) = self.probe_ground(cur_feet, radius, max_slope_cos, 0.015, scratch) {
                // A positive world Z is normal when walking uphill. Reject
                // separation along the contact normal (jump), not the world up.
                if cur_vel.dot(gn) <= 1e-3 {
                    grounded = true;
                    ground_normal = gn;
                }
            }
        }

        CapsuleMoveResult {
            feet: cur_feet,
            vel: cur_vel,
            grounded,
            ground_normal,
            hit_wall,
            hit_ceiling,
        }
    }

    fn probe_ground(
        &self, feet: Vec3, radius: f32, max_slope_cos: f32, probe_dist: f32, scratch: &mut Vec<u32>,
    ) -> Option<Vec3> {
        self.probe_support(feet, radius, max_slope_cos, probe_dist, scratch).map(|x| x.0)
    }

    pub(crate) fn probe_support(
        &self,
        feet: Vec3,
        radius: f32,
        max_slope_cos: f32,
        probe_dist: f32,
        scratch: &mut Vec<u32>,
    ) -> Option<(Vec3, u32)> {
        let p0 = feet + Vec3::new(0.0, 0.0, radius);
        self.sphere_query(p0, radius + probe_dist + 0.01, scratch);

        let mut best_dist_sq = (radius + probe_dist) * (radius + probe_dist);
        let mut best_normal = None;

        for &tri_idx in scratch.iter() {
            let tri = &self.tris[tri_idx as usize];
            if !is_collidable_flags(tri.flags) {
                continue;
            }
            if (tri.flags & TRI_FLAG_ONE_WAY) != 0 && (p0 - tri.a).dot(tri.normal) < -0.02 {
                continue;
            }
            let q = closest_point_on_triangle(p0, tri.a, tri.b, tri.c);
            let delta = p0 - q;
            let d2 = delta.len_sq();
            if d2 <= best_dist_sq && d2 > 1e-10 {
                let n = delta * (1.0 / d2.sqrt());
                if n.z >= max_slope_cos {
                    best_dist_sq = d2;
                    best_normal = Some((n, tri.instance));
                }
            }
        }

        best_normal
    }

    pub fn sphere_bounce(
        &self,
        pos: Vec3,
        vel: Vec3,
        radius: f32,
        dt: f32,
        restitution: f32,
        friction: f32,
    ) -> SphereBounceResult {
        if self.nodes.is_empty() || dt <= 0.0 {
            return SphereBounceResult {
                pos: pos + vel * dt.max(0.0),
                vel,
                hit: false,
                hit_pos: Vec3::ZERO,
                hit_normal: Vec3::ZERO,
                material_id: 0,
            };
        }

        let disp = vel * dt;
        let max_step = (radius * 0.45).max(0.02);
        let substeps = if disp.len() > max_step {
            ((disp.len() / max_step).ceil() as usize).clamp(1, 64)
        } else {
            1
        };
        let sub_dt = dt / substeps as f32;

        let mut cur_pos = pos;
        let mut cur_vel = vel;
        let mut any_hit = false;
        let mut last_hit_pos = Vec3::ZERO;
        let mut last_hit_normal = Vec3::ZERO;
        let mut last_material_id = 0u16;
        let mut scratch = Vec::with_capacity(16);

        for _ in 0..substeps {
            cur_pos += cur_vel * sub_dt;

            for _ in 0..4 {
                self.sphere_query(cur_pos, radius + 0.01, &mut scratch);

                let mut best_pen = 0.0f32;
                let mut best_n = Vec3::ZERO;
                let mut best_q = Vec3::ZERO;
                let mut best_mat = 0u16;

                for &tri_idx in scratch.iter() {
                    let tri = &self.tris[tri_idx as usize];
                    if !is_collidable_flags(tri.flags) {
                        continue;
                    }
                    if (tri.flags & TRI_FLAG_ONE_WAY) != 0
                        && (cur_pos - tri.a).dot(tri.normal) < -radius * 0.25
                    {
                        continue;
                    }
                    let q = closest_point_on_triangle(cur_pos, tri.a, tri.b, tri.c);
                    let delta = cur_pos - q;
                    let d2 = delta.len_sq();
                    if d2 >= radius * radius {
                        continue;
                    }
                    let (n, dist) = if d2 > 1e-10 {
                        let d = d2.sqrt();
                        (delta * (1.0 / d), d)
                    } else {
                        let n = if cur_vel.dot(tri.normal) <= 0.0 {
                            tri.normal
                        } else {
                            -tri.normal
                        };
                        (n, 0.0)
                    };
                    let pen = radius - dist;
                    if pen > best_pen {
                        best_pen = pen;
                        best_n = n;
                        best_q = q;
                        best_mat = tri.material_id;
                    }
                }

                if best_pen <= 1e-5 || best_n == Vec3::ZERO {
                    break;
                }

                cur_pos += best_n * (best_pen + 1e-5);
                any_hit = true;
                last_hit_pos = best_q;
                last_hit_normal = best_n;
                last_material_id = best_mat;

                let vn_scalar = cur_vel.dot(best_n);
                if vn_scalar < 0.0 {
                    let vn = best_n * vn_scalar;
                    let vt = cur_vel - vn;
                    let bounce_vn = if -vn_scalar < 0.02 {
                        Vec3::ZERO
                    } else {
                        -vn * restitution.max(0.0)
                    };
                    let damped_vt = vt * (1.0 - friction).clamp(0.0, 1.0);
                    cur_vel = bounce_vn + damped_vt;
                }
            }
        }

        SphereBounceResult {
            pos: cur_pos,
            vel: cur_vel,
            hit: any_hit,
            hit_pos: last_hit_pos,
            hit_normal: last_hit_normal,
            material_id: last_material_id,
        }
    }
}

#[inline]
fn surface_area(aabb: &Aabb) -> f32 {
    let d = aabb.max - aabb.min;
    if d.x < 0.0 || d.y < 0.0 || d.z < 0.0 {
        return 0.0;
    }
    2.0 * (d.x * d.y + d.y * d.z + d.z * d.x)
}

#[inline]
fn axis_val(v: Vec3, axis: usize) -> f32 {
    match axis {
        0 => v.x,
        1 => v.y,
        _ => v.z,
    }
}

fn partition_tris(tris: &mut [CollisionTri], axis: usize, split_pos: f32) -> usize {
    let mut i = 0usize;
    let mut j = tris.len();
    while i < j {
        if axis_val(tris[i].centroid(), axis) < split_pos {
            i += 1;
        } else {
            j -= 1;
            tris.swap(i, j);
        }
    }
    i
}

pub(crate) fn closest_pair_segment_triangle(
    p0: Vec3,
    p1: Vec3,
    a: Vec3,
    b: Vec3,
    c: Vec3,
    tri_normal: Vec3,
) -> (Vec3, Vec3) {
    let q0 = closest_point_on_triangle(p0, a, b, c);
    let mut best_s = p0;
    let mut best_t = q0;
    let mut best_d2 = p0.dist_sq(q0);

    let q1 = closest_point_on_triangle(p1, a, b, c);
    let d2 = p1.dist_sq(q1);
    if d2 < best_d2 {
        best_d2 = d2;
        best_s = p1;
        best_t = q1;
    }

    let seg = p1 - p0;
    let denom = tri_normal.dot(seg);
    if denom.abs() > 1e-8 {
        let t = (a - p0).dot(tri_normal) / denom;
        if t > 0.0 && t < 1.0 {
            let sp = p0 + seg * t;
            let tp = closest_point_on_triangle(sp, a, b, c);
            let d2_plane = sp.dist_sq(tp);
            if d2_plane < best_d2 {
                best_d2 = d2_plane;
                best_s = sp;
                best_t = tp;
            }
        }
    }

    for (ea, eb) in [(a, b), (b, c), (c, a)] {
        let (sp, tp) = closest_points_segment_segment(p0, p1, ea, eb);
        let d2_edge = sp.dist_sq(tp);
        if d2_edge < best_d2 {
            best_d2 = d2_edge;
            best_s = sp;
            best_t = tp;
        }
    }

    (best_s, best_t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_quad(tris: &mut Vec<CollisionTri>, a: Vec3, b: Vec3, c: Vec3, d: Vec3, mat: u16) {
        tris.push(CollisionTri::new(a, b, c, mat, TRI_FLAG_SOLID));
        tris.push(CollisionTri::new(a, c, d, mat, TRI_FLAG_SOLID));
    }

    fn build_test_arena() -> CollisionMesh {
        let mut tris = Vec::new();
        // Multi-triangle flat floor at z = 0 (seam at x = 0 and y = 0)
        push_quad(
            &mut tris,
            Vec3::new(-10.0, -10.0, 0.0),
            Vec3::new(0.0, -10.0, 0.0),
            Vec3::new(0.0, 10.0, 0.0),
            Vec3::new(-10.0, 10.0, 0.0),
            1,
        );
        push_quad(
            &mut tris,
            Vec3::new(0.0, -10.0, 0.0),
            Vec3::new(10.0, -10.0, 0.0),
            Vec3::new(10.0, 10.0, 0.0),
            Vec3::new(0.0, 10.0, 0.0),
            1,
        );

        // Tall vertical wall at x = 6 (height 4)
        push_quad(
            &mut tris,
            Vec3::new(6.0, -10.0, 0.0),
            Vec3::new(6.0, -10.0, 4.0),
            Vec3::new(6.0, 10.0, 4.0),
            Vec3::new(6.0, 10.0, 0.0),
            2,
        );

        // Angled 45-degree wall from (2, 4, 0) to (6, 8, 0)
        push_quad(
            &mut tris,
            Vec3::new(2.0, 4.0, 0.0),
            Vec3::new(6.0, 8.0, 0.0),
            Vec3::new(6.0, 8.0, 4.0),
            Vec3::new(2.0, 4.0, 4.0),
            3,
        );

        // Walkable ramp along +Y at x in [-4, -2], y in [2, 6], z from 0 to 1.5 (~20.5 deg)
        push_quad(
            &mut tris,
            Vec3::new(-4.0, 2.0, 0.0),
            Vec3::new(-2.0, 2.0, 0.0),
            Vec3::new(-2.0, 6.0, 1.5),
            Vec3::new(-4.0, 6.0, 1.5),
            4,
        );

        // Low stair step at x in [3, 5], y in [-4, -2], top z = 0.25
        push_quad(
            &mut tris,
            Vec3::new(3.0, -4.0, 0.0),
            Vec3::new(3.0, -2.0, 0.0),
            Vec3::new(3.0, -2.0, 0.25),
            Vec3::new(3.0, -4.0, 0.25),
            5,
        );
        push_quad(
            &mut tris,
            Vec3::new(3.0, -4.0, 0.25),
            Vec3::new(5.0, -4.0, 0.25),
            Vec3::new(5.0, -2.0, 0.25),
            Vec3::new(3.0, -2.0, 0.25),
            5,
        );

        // Ceiling at z = 3.5 over x in [-2, 2], y in [-2, 2]
        push_quad(
            &mut tris,
            Vec3::new(-2.0, -2.0, 3.5),
            Vec3::new(-2.0, 2.0, 3.5),
            Vec3::new(2.0, 2.0, 3.5),
            Vec3::new(2.0, -2.0, 3.5),
            6,
        );

        CollisionMesh::new(tris)
    }

    #[test]
    fn raycast_and_los_arena() {
        let mesh = build_test_arena();
        let hit = mesh
            .raycast(Vec3::new(0.0, 0.0, 1.0), Vec3::new(1.0, 0.0, 0.0), 20.0)
            .expect("should hit wall at x=6");
        assert!((hit.t - 6.0).abs() < 1e-4);
        assert_eq!(hit.material_id, 2);
        assert!((hit.normal.x + 1.0).abs() < 1e-4);

        assert!(!mesh.has_los(Vec3::new(0.0, 0.0, 1.0), Vec3::new(7.0, 0.0, 1.0)));
        assert!(mesh.has_los(Vec3::new(0.0, 0.0, 1.0), Vec3::new(5.5, 0.0, 1.0)));

        let (gz, gn) = mesh
            .ground_height_below(Vec3::new(0.0, 0.0, 2.0), 10.0)
            .expect("floor below");
        assert!(gz.abs() < 1e-4);
        assert!((gn.z - 1.0).abs() < 1e-4);
    }

    #[test]
    fn capsule_land_seam_walk_and_wall_slide() {
        let mesh = build_test_arena();
        let radius = 0.35;
        let height = 1.8;
        let max_slope_cos = 0.65;
        let step_height = 0.35;

        // Drop onto floor
        let res = mesh.resolve_capsule(
            Vec3::new(-0.5, 0.0, 0.15),
            Vec3::new(0.0, 0.0, -0.3),
            radius,
            height,
            max_slope_cos,
            step_height,
        );
        assert!(res.grounded);
        assert!(res.feet.z.abs() < 1e-3);
        assert!(res.vel.z.abs() < 1e-4);

        // Walk horizontally across the x=0 coplanar floor seam with zero wall hits
        let mut feet = res.feet;
        for _ in 0..10 {
            let r = mesh.resolve_capsule(
                feet,
                Vec3::new(0.1, 0.0, -0.01),
                radius,
                height,
                max_slope_cos,
                step_height,
            );
            assert!(r.grounded);
            assert!(!r.hit_wall, "seam should not trigger hit_wall");
            feet = r.feet;
        }
        assert!((feet.x - 0.5).abs() < 1e-2);

        // Slide along 45-degree wall without tunneling
        let mut wall_feet = Vec3::new(3.5, 6.2, 0.0);
        for _ in 0..12 {
            let r = mesh.resolve_capsule(
                wall_feet,
                Vec3::new(0.25, 0.0, 0.0),
                radius,
                height,
                max_slope_cos,
                step_height,
            );
            wall_feet = r.feet;
            // Wall line is y - x = 2; capsule starts on y - x > 2 side
            assert!(wall_feet.y - wall_feet.x > 2.0 + radius * 0.9);
        }
        assert!(wall_feet.y > 6.5, "should slide along +Y diagonal");
    }

    #[test]
    fn capsule_ramp_step_up_and_tall_wall() {
        let mesh = build_test_arena();
        let radius = 0.35;
        let height = 1.8;
        let max_slope_cos = 0.65;
        let step_height = 0.35;

        // Climb walkable ramp
        let mut ramp_feet = Vec3::new(-3.0, 1.5, 0.0);
        for _ in 0..25 {
            let r = mesh.resolve_capsule(
                ramp_feet,
                Vec3::new(0.0, 0.12, -0.02),
                radius,
                height,
                max_slope_cos,
                step_height,
            );
            ramp_feet = r.feet;
        }
        assert!(
            ramp_feet.z > 0.5,
            "should climb ramp, got z={}",
            ramp_feet.z
        );

        // Step up low stair (height 0.25 <= step_height 0.35)
        let mut stair_feet = Vec3::new(2.55, -3.0, 0.0);
        for _ in 0..8 {
            let r = mesh.resolve_capsule(
                stair_feet,
                Vec3::new(0.15, 0.0, -0.02),
                radius,
                height,
                max_slope_cos,
                step_height,
            );
            stair_feet = r.feet;
        }
        assert!(
            stair_feet.x > 3.2,
            "should cross onto stair top, x={}",
            stair_feet.x
        );
        assert!(
            (stair_feet.z - 0.25).abs() < 0.02,
            "should rest on stair top z=0.25, got {}",
            stair_feet.z
        );

        // Stop cleanly at tall wall at x = 6
        let mut tall_feet = Vec3::new(5.2, 0.0, 0.0);
        for _ in 0..15 {
            let r = mesh.resolve_capsule(
                tall_feet,
                Vec3::new(0.4, 0.0, -0.02),
                radius,
                height,
                max_slope_cos,
                step_height,
            );
            tall_feet = r.feet;
            assert!(tall_feet.x <= 6.0 - radius + 0.01);
        }
    }

    #[test]
    fn sphere_bounce_grenade_physics() {
        let mesh = build_test_arena();
        let mut pos = Vec3::new(5.5, 0.0, 1.5);
        let mut vel = Vec3::new(10.0, 0.0, 0.0);
        let bounce = mesh.sphere_bounce(pos, vel, 0.1, 0.1, 0.6, 0.1);
        assert!(bounce.hit);
        assert!(bounce.vel.x < 0.0, "should bounce back off x=6 wall");
        assert!((bounce.hit_normal.x + 1.0).abs() < 1e-4);

        // Floor bounce and settle
        pos = Vec3::new(0.0, 0.0, 0.3);
        vel = Vec3::new(2.0, 0.0, -6.0);
        let floor_hit = mesh.sphere_bounce(pos, vel, 0.1, 0.1, 0.5, 0.2);
        assert!(floor_hit.hit);
        assert!(floor_hit.vel.z > 0.0);
        assert!(floor_hit.pos.z >= 0.1 - 1e-4);
    }
}
