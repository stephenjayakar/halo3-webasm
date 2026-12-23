//! Original Halo 3 vehicle following camera collision & obstacle handling.
//!
//! Compiles unmodified routines from:
//! - `source/camera/following_camera.cpp` (`c_following_camera::update` focus geometry & flags)
//! - `source/camera/observer.cpp` (`observer_update_result`, `observer_update_collision`,
//!   `observer_handle_camera_collision`, `observer_update_collision_distance`,
//!   `observer_fix_focus_position_to_safe_position`, `observer_fix_point_for_collision`,
//!   `observer_compute_collision_radius`, `observer_clamp_to_water_surface`)
//! - `source/physics/collision_features.cpp` (`collision_features_from_point`,
//!   `collision_features_from_polygon`, `collision_sphere_test_vector`,
//!   `collision_cylinder_test_vector`, `collision_prism_test_vector`,
//!   `collision_features_test_vector`)
//! - `source/physics/collisions.cpp` (`collision_move_point`, `collision_move_point_with_features`)
//! - `source/rasterizer/rasterizer_globals.cpp` (`global_z_near = 0.0078125f`)
//!
//! Notes on Halo 3 parity and missing browser dependencies:
//! - In Halo 3, `c_following_camera::update` sets `command->flags = 0x0c21` (or `0x0e21`
//!   for variable-up vehicles) and never sets bit 12 (`0x1000`). Thus `observer_update_collision_distance`
//!   resets `interpolation = 1.0`, and obstacle edge retraction/restoration is driven by
//!   `observer_handle_camera_collision`'s four `±0.174 * distance` offset probes with 10-step
//!   bisection plus `observer_fix_point_for_collision` at the near-clip sphere radius
//!   (`observer_compute_collision_radius` ≈ `0.0106 WU` at 70° FOV).
//! - Bit 12 (`FLAG_DISTANCE_INTERPOLATION`) is retained verbatim from `observer.cpp:1049`
//!   for testing/completeness without altering `c_following_camera`'s default flags.
//! - `port/app/features/high_hz_interpolation.cpp` (lines 1054-1055, 1169-1171) explicitly leaves
//!   camera collision per-frame (unblended) and only interpolates the tick-driven anchor.
//! - Missing browser dependencies:
//!   1. `collision_test_point` (`source/physics/collisions.cpp:278`) relies on solid BSP leaf
//!      classification (`bsp3d_test_point`). `CollisionMesh` is a triangle BVH without solid leaf
//!      volumes, so `h3_follow_point_solid` returns `false` unless an alternate classifier exists.
//!   2. `water_physics_get_depth_at_point` has no browser water volumes and returns Halo 3's
//!      no-water sentinel `-FLT_MAX`.

use std::ffi::c_void;

use crate::{
    bvh::{is_collidable_flags, CollisionMesh, TRI_FLAG_ONE_WAY},
    math::{closest_point_on_triangle, Aabb, Vec3},
};

/// `s_observer_command::flags` bit 0: valid command (`following_camera.cpp:479`).
pub const FLAG_VALID: u32 = 1 << 0;
/// `s_observer_command::flags` bit 4: disable camera collision (`observer.cpp:1714`).
pub const FLAG_DISABLE_COLLISION: u32 = 1 << 4;
/// `s_observer_command::flags` bit 5: ignore ultimate parent object (`following_camera.cpp:428`).
pub const FLAG_IGNORE_OBJECTS: u32 = 1 << 5;
/// `s_observer_command::flags` bit 9: `focus_offset_in_view_space` (`following_camera.cpp:487`).
pub const FLAG_VIEW_SPACE_OFFSET: u32 = 1 << 9;
/// `s_observer_command::flags` bit 10: supply `parent_position` for safe-focus and near-clip fix (`following_camera.cpp:513`).
pub const FLAG_SAFE_PARENT: u32 = 1 << 10;
/// `s_observer_command::flags` bit 11: command supplies horizontal FOV (`following_camera.cpp:404`).
pub const FLAG_USE_FOV: u32 = 1 << 11;
/// `s_observer_command::flags` bit 12: enable `observer_update_collision_distance` stateful
/// `interpolation` / `interpolation_rate` retraction and restoration (`observer.cpp:1049`).
/// Not set by `c_following_camera::update` in Halo 3.
pub const FLAG_DISTANCE_INTERPOLATION: u32 = 1 << 12;

/// Exact default `s_observer_command::flags` produced by `c_following_camera::update`
/// for a seated vehicle camera without variable camera up (`0x0c21`).
pub const FOLLOW_CAMERA_FLAGS: u32 =
    FLAG_VALID | FLAG_IGNORE_OBJECTS | FLAG_SAFE_PARENT | FLAG_USE_FOV;

/// Persistent per-user observer collision interpolation state
/// (`s_player_block::interpolation`, `interpolation_rate`, `observer_globals_types.h:117`).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FollowObstacleState {
    pub interpolation: f32,
    pub interpolation_rate: f32,
}

impl Default for FollowObstacleState {
    fn default() -> Self {
        Self::new()
    }
}

impl FollowObstacleState {
    pub const fn new() -> Self {
        Self {
            interpolation: 1.0,
            interpolation_rate: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.interpolation = 1.0;
        self.interpolation_rate = 0.0;
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct FollowCameraInput {
    pub anchor: Vec3,
    pub parent_position: Vec3,
    pub track_offset: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub horizontal_fov: f32,
    pub vertical_fov: f32,
    pub dt: f32,
    pub flags: u32,
    pub up_hint: Vec3,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FollowCameraOutput {
    pub position: Vec3,
    pub focus_position: Vec3,
    pub forward: Vec3,
    pub up: Vec3,
    pub distance: f32,
    pub desired_distance: f32,
    pub collision_radius: f32,
}

#[repr(C)]
struct CollisionFeatureListOpaque {
    counts: [i16; 3],
}

extern "C" {
    fn h3_follow_collision_radius(horizontal_fov: f32, vertical_fov: f32) -> f32;
    fn h3_follow_obstacle_resolve(
        world: *const c_void,
        state: *mut FollowObstacleState,
        input: *const FollowCameraInput,
        output: *mut FollowCameraOutput,
    );
    fn h3_follow_push_triangle(
        features: *mut CollisionFeatureListOpaque,
        a: *const Vec3,
        b: *const Vec3,
        c: *const Vec3,
        normal: *const Vec3,
        one_way: bool,
        feature_radius: f32,
        margin: f32,
    );
}

#[no_mangle]
unsafe extern "C" fn h3_follow_ray(
    world: *const c_void,
    _collision_flags: u32,
    origin: *const Vec3,
    end: *const Vec3,
    fraction: *mut f32,
    hit_point: *mut Vec3,
) -> bool {
    let world = unsafe { &*world.cast::<CollisionMesh>() };
    let p0 = unsafe { *origin };
    let p1 = unsafe { *end };
    let d = p1 - p0;
    let len = d.len();
    if len > 1e-4 {
        if let Some(hit) = world.observer_ray(p0, d * len.recip(), len) {
            unsafe {
                *fraction = (hit.t / len).clamp(0.0, 1.0);
                *hit_point = hit.pos;
            }
            return true;
        }
    }
    false
}

#[no_mangle]
unsafe extern "C" fn h3_follow_point_solid(
    _world: *const c_void,
    _collision_flags: u32,
    _point: *const Vec3,
) -> bool {
    // CollisionMesh is a triangle BVH without Halo 3 solid BSP leaf classification
    // (bsp3d_test_point in source/physics/collisions.cpp:285).
    false
}

#[no_mangle]
unsafe extern "C" fn h3_follow_sphere_features(
    world: *const c_void,
    collision_flags: u32,
    center: *const Vec3,
    search_radius: f32,
    feature_radius: f32,
    margin: f32,
    features: *mut CollisionFeatureListOpaque,
) -> bool {
    let world = unsafe { &*world.cast::<CollisionMesh>() };
    if world.nodes.is_empty() || search_radius <= 0.0 || !search_radius.is_finite() {
        return false;
    }
    let c = unsafe { *center };
    let r = search_radius;
    let r_sq = r * r;
    let query = Aabb {
        min: Vec3::new(c.x - r, c.y - r, c.z - r),
        max: Vec3::new(c.x + r, c.y + r, c.z + r),
    };

    let mut stack = [0u32; 64];
    let mut sp = 1usize;
    stack[0] = 0;

    while sp > 0 {
        sp -= 1;
        let node = &world.nodes[stack[sp] as usize];
        if !aabb_overlaps(&node.bounds, &query) {
            continue;
        }
        if node.is_leaf() {
            let start = node.first as usize;
            let end = start + node.count as usize;
            for tri in &world.tris[start..end] {
                if !is_collidable_flags(tri.flags)
                    || !crate::source::collision_surface(tri.flags, collision_flags)
                {
                    continue;
                }
                let counts = unsafe { (*features).counts };
                if counts[0] >= 256 && counts[1] >= 256 && counts[2] >= 256 {
                    return true;
                }
                let closest = closest_point_on_triangle(c, tri.a, tri.b, tri.c);
                if (closest - c).len_sq() <= r_sq {
                    let one_way = (tri.flags & TRI_FLAG_ONE_WAY) != 0;
                    unsafe {
                        h3_follow_push_triangle(
                            features,
                            &tri.a,
                            &tri.b,
                            &tri.c,
                            &tri.normal,
                            one_way,
                            feature_radius,
                            margin,
                        );
                    }
                }
            }
        } else {
            if sp + 2 <= stack.len() {
                stack[sp] = node.right;
                stack[sp + 1] = node.left;
                sp += 2;
            }
        }
    }

    let counts = unsafe { (*features).counts };
    counts[0] > 0 || counts[1] > 0 || counts[2] > 0
}

#[inline]
fn aabb_overlaps(a: &Aabb, b: &Aabb) -> bool {
    a.max.x >= b.min.x
        && a.min.x <= b.max.x
        && a.max.y >= b.min.y
        && a.min.y <= b.max.y
        && a.max.z >= b.min.z
        && a.min.z <= b.max.z
}

/// Computes Halo 3's exact near-clip camera collision radius
/// (`observer_compute_collision_radius`, `source/camera/observer.cpp:439`).
pub fn collision_radius(horizontal_fov: f32, vertical_fov: f32) -> f32 {
    unsafe { h3_follow_collision_radius(horizontal_fov, vertical_fov) }
}

/// Resolves vehicle following camera position and collision using Halo 3's
/// `c_following_camera::update` focus geometry and `observer_handle_camera_collision`.
pub fn resolve_follow_camera(
    world: &CollisionMesh,
    state: &mut FollowObstacleState,
    input: &FollowCameraInput,
) -> FollowCameraOutput {
    let mut output = FollowCameraOutput {
        position: input.anchor,
        focus_position: input.anchor,
        forward: Vec3::new(1.0, 0.0, 0.0),
        up: Vec3::UP,
        distance: 0.0,
        desired_distance: 0.0,
        collision_radius: 0.0,
    };
    unsafe {
        h3_follow_obstacle_resolve(
            std::ptr::from_ref(world).cast(),
            state,
            input,
            &mut output,
        );
    }
    output
}

/// Drop-in helper for `vehicles.rs::ride_camera` using `c_following_camera`'s
/// exact default flags (`FOLLOW_CAMERA_FLAGS = 0x0c21`).
#[allow(clippy::too_many_arguments)]
pub fn ride_camera_position(
    world: &CollisionMesh,
    state: &mut FollowObstacleState,
    anchor: Vec3,
    parent_position: Vec3,
    track_offset: Vec3,
    yaw: f32,
    pitch: f32,
    horizontal_fov: f32,
    dt: f32,
) -> Vec3 {
    let input = FollowCameraInput {
        anchor,
        parent_position,
        track_offset,
        yaw,
        pitch,
        horizontal_fov,
        vertical_fov: 0.0,
        dt,
        flags: FOLLOW_CAMERA_FLAGS,
        up_hint: Vec3::UP,
    };
    resolve_follow_camera(world, state, &input).position
}
