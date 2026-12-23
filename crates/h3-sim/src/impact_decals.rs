//! Safe Rust + WASM FFI adapter for Halo 3's environment impact decal routines
//! compiled via `@source` in `crates/h3-sim/native/impact_decals.cpp.in`:
//! - `source/effects/decals.cpp` (`decal_system_create` projection/randomization,
//!   `c_decal_system::check_overlap`, `c_decal::create`, `c_decal::choose_sprite`,
//!   `c_decal::get_fade`, `decals_fade_ratio`, `decals_camera_distance`,
//!   `c_decal_system::frame_advance_all`, `s_decal_projection_builder::initialize`,
//!   `s_decal_projection_builder::build_projection`, `decals_build_floating_quad`,
//!   `line_segment_intersects_unit_texture_tile`, `decals_compute_vertex_basis`)
//! - `source/effects/effects.cpp` (`build_common_effect_vectors`,
//!   `effect_get_part_to_world_matrix` bit 0 `face down regardless of location`,
//!   `effect_should_skip_event`, `effect_start_event` delay bounds)
//! - `source/math/function_definition_types.h` (`c_spline_function_compact::evaluate`,
//!   `c_linear_function_compact::evaluate`)

use core::cell::{Cell, RefCell};

use crate::math::Vec3;

/// Packed 4x3 projection matrix matching `real_matrix4x3` (scale, forward, left, up, position).
pub type ProjectionMatrix = [f32; 13];

/// Floats per GPU vertex emitted by `sim_impact_decal_clip_triangles` /
/// `sim_impact_decal_build_floating_quad`.
pub const GPU_VERTEX_FLOATS: usize = 16;

/// Clipped decal vertex emitted by `h3_impact_decal_clip_triangles` /
/// `h3_impact_decal_build_floating_quad` (14 floats = 56 bytes).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DecalClipVertex {
    pub pos: [f32; 3],
    pub uv: [f32; 2],
    pub normal: [f32; 3],
    pub tangent: [f32; 3],
    pub binormal: [f32; 3],
}

/// GPU-ready decal vertex emitted by `h3_impact_decal_clip_triangles_gpu` /
/// `h3_impact_decal_build_floating_quad_gpu` (16 floats = 64 bytes).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DecalGpuVertex {
    pub pos: [f32; 3],
    pub tile_uv: [f32; 2],
    pub sprite_uv: [f32; 2],
    pub normal: [f32; 3],
    pub tangent: [f32; 3],
    pub binormal: [f32; 3],
}

/// Result of `build_system_projection` (`source/effects/decals.cpp::decal_system_create`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SystemProjection {
    pub matrix: ProjectionMatrix,
    pub flags: u32,
    pub rotation: f32,
}

/// Result of `sample_layer` (`source/effects/decals.cpp::c_decal::create` + `choose_sprite`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayerSample {
    pub half_width: f32,
    pub half_radius: f32,
    pub fade_time: f32,
    pub lifespan: f32,
    pub sprite_uv: [f32; 4],
}

extern "C" {
    pub fn h3_impact_decal_should_skip(skip_fraction: f32, seed_io: *mut u32) -> i32;

    pub fn h3_impact_decal_sample_delay(
        delay_min: f32,
        delay_max: f32,
        seed_io: *mut u32,
    ) -> f32;

    pub fn h3_impact_decal_resolve_direction(
        location_id: i32,
        part_flags: u32,
        normal: *const f32,
        direction: *const f32,
        out_forward: *mut f32,
    );

    pub fn h3_impact_decal_build_system_projection(
        def_flags: u32,
        point: *const f32,
        forward: *const f32,
        up_opt: *const f32,
        seed_io: *mut u32,
        out_matrix: *mut f32,
        out_sys_flags: *mut u32,
        out_rotation: *mut f32,
    );

    pub fn h3_impact_decal_check_overlap(
        point: *const f32,
        radius_max: f32,
        overlap_amount: f32,
        overlap_max_count: u32,
        existing_centers_xyz: *const f32,
        existing_count: i32,
    ) -> i32;

    pub fn h3_impact_decal_sample_layer(
        radius_min: f32,
        radius_max: f32,
        decay_min: f32,
        decay_max: f32,
        lifespan_min: f32,
        lifespan_max: f32,
        bitmap_aspect: f32,
        has_sprite: i32,
        seq_count: i32,
        seq_sprite_counts: *const i32,
        sprite_bounds_xywh: *const f32,
        seed_io: *mut u32,
        out_params: *mut f32,
    );

    pub fn h3_impact_decal_step_age(age: f32, dt: f32, lifespan: f32, out_age: *mut f32) -> i32;

    pub fn h3_impact_decal_eval_fade(
        age: f32,
        lifespan: f32,
        fade_time: f32,
        near_distance: f32,
        far_distance: f32,
        center: *const f32,
        cam_pos: *const f32,
    ) -> f32;

    pub fn h3_impact_decal_build_floating_quad(
        sys_matrix: *const f32,
        sys_flags: u32,
        hit_point: *const f32,
        hit_normal: *const f32,
        half_width: f32,
        half_radius: f32,
        clamp_angle_deg: f32,
        cull_angle_deg: f32,
        out_quad: *mut DecalClipVertex,
    ) -> i32;

    pub fn h3_impact_decal_build_floating_quad_gpu(
        sys_matrix: *const f32,
        sys_flags: u32,
        hit_point: *const f32,
        hit_normal: *const f32,
        half_width: f32,
        half_radius: f32,
        clamp_angle_deg: f32,
        cull_angle_deg: f32,
        sprite_uv: *const f32,
        u_tiles: f32,
        v_tiles: f32,
        out_tris: *mut DecalGpuVertex,
    ) -> i32;

    pub fn h3_impact_decal_clip_triangles(
        sys_matrix: *const f32,
        sys_flags: u32,
        half_width: f32,
        half_radius: f32,
        max_depth: f32,
        clamp_angle_deg: f32,
        cull_angle_deg: f32,
        tri_positions_xyz: *const f32,
        tri_count: i32,
        out_verts: *mut DecalClipVertex,
        max_out_verts: i32,
    ) -> i32;

    pub fn h3_impact_decal_clip_triangles_gpu(
        sys_matrix: *const f32,
        sys_flags: u32,
        half_width: f32,
        half_radius: f32,
        max_depth: f32,
        clamp_angle_deg: f32,
        cull_angle_deg: f32,
        sprite_uv: *const f32,
        u_tiles: f32,
        v_tiles: f32,
        tri_positions_xyz: *const f32,
        tri_count: i32,
        out_verts: *mut DecalGpuVertex,
        max_out_verts: i32,
    ) -> i32;

    pub fn h3_impact_decal_eval_multipart(
        input: f32,
        part_count: i32,
        part_types: *const i32,
        domain_maxs: *const f32,
        coeffs_x4: *const f32,
        clamp_unit: i32,
        lower: f32,
        upper: f32,
    ) -> f32;

    pub fn h3_impact_decal_eval_scalar_function(
        fn_type: i32,
        input: f32,
        part_count: i32,
        part_types: *const i32,
        domain_maxs: *const f32,
        coeffs_x4: *const f32,
        clamp_unit: i32,
        constant: i32,
        lower: f32,
        upper: f32,
    ) -> f32;

    pub fn h3_impact_decal_eval_color_function(
        fn_type: i32,
        input: f32,
        part_count: i32,
        part_types: *const i32,
        domain_maxs: *const f32,
        coeffs_x4: *const f32,
        clamp_unit: i32,
        color_count: i32,
        colors_rgb: *const f32,
        out_rgb: *mut f32,
    );

    pub fn h3_impact_decal_segment_hits_tile(p1: *const f32, p2: *const f32) -> i32;
}

pub fn should_skip(skip_fraction: f32, seed: &mut u32) -> bool {
    unsafe { h3_impact_decal_should_skip(skip_fraction, seed as *mut u32) != 0 }
}

pub fn sample_delay(delay_min: f32, delay_max: f32, seed: &mut u32) -> f32 {
    unsafe { h3_impact_decal_sample_delay(delay_min, delay_max, seed as *mut u32) }
}

pub fn resolve_direction(location_id: i32, part_flags: u32, normal: Vec3, direction: Vec3) -> Vec3 {
    let n = [normal.x, normal.y, normal.z];
    let d = [direction.x, direction.y, direction.z];
    let mut out = [0.0f32; 3];
    unsafe {
        h3_impact_decal_resolve_direction(
            location_id,
            part_flags,
            n.as_ptr(),
            d.as_ptr(),
            out.as_mut_ptr(),
        );
    }
    Vec3::new(out[0], out[1], out[2])
}

pub fn build_system_projection(
    def_flags: u32,
    point: Vec3,
    forward: Vec3,
    up: Option<Vec3>,
    seed: &mut u32,
) -> SystemProjection {
    let p = [point.x, point.y, point.z];
    let f = [forward.x, forward.y, forward.z];
    let u = up.map(|v| [v.x, v.y, v.z]);
    let mut matrix = [0.0f32; 13];
    let mut flags = 0u32;
    let mut rotation = 0.0f32;
    unsafe {
        h3_impact_decal_build_system_projection(
            def_flags,
            p.as_ptr(),
            f.as_ptr(),
            u.as_ref().map_or(core::ptr::null(), |a| a.as_ptr()),
            seed as *mut u32,
            matrix.as_mut_ptr(),
            &mut flags,
            &mut rotation,
        );
    }
    SystemProjection {
        matrix,
        flags,
        rotation,
    }
}

pub fn check_overlap(
    point: Vec3,
    radius_max: f32,
    overlap_amount: f32,
    overlap_max_count: u32,
    existing_centers: &[[f32; 3]],
) -> bool {
    let p = [point.x, point.y, point.z];
    unsafe {
        h3_impact_decal_check_overlap(
            p.as_ptr(),
            radius_max,
            overlap_amount,
            overlap_max_count,
            if existing_centers.is_empty() {
                core::ptr::null()
            } else {
                existing_centers.as_ptr().cast::<f32>()
            },
            existing_centers.len() as i32,
        ) != 0
    }
}

#[allow(clippy::too_many_arguments)]
pub fn sample_layer(
    radius_min: f32,
    radius_max: f32,
    decay_min: f32,
    decay_max: f32,
    lifespan_min: f32,
    lifespan_max: f32,
    bitmap_aspect: f32,
    seq_sprite_counts: &[i32],
    sprite_bounds_xywh: &[[f32; 4]],
    seed: &mut u32,
) -> LayerSample {
    let mut out = [0.0f32; 8];
    let has_sprite = i32::from(!seq_sprite_counts.is_empty() && !sprite_bounds_xywh.is_empty());
    unsafe {
        h3_impact_decal_sample_layer(
            radius_min,
            radius_max,
            decay_min,
            decay_max,
            lifespan_min,
            lifespan_max,
            bitmap_aspect,
            has_sprite,
            seq_sprite_counts.len() as i32,
            if has_sprite != 0 {
                seq_sprite_counts.as_ptr()
            } else {
                core::ptr::null()
            },
            if has_sprite != 0 {
                sprite_bounds_xywh.as_ptr().cast::<f32>()
            } else {
                core::ptr::null()
            },
            seed as *mut u32,
            out.as_mut_ptr(),
        );
    }
    LayerSample {
        half_width: out[0],
        half_radius: out[1],
        fade_time: out[2],
        lifespan: out[3],
        sprite_uv: [out[4], out[5], out[6], out[7]],
    }
}

pub fn step_age(age: f32, dt: f32, lifespan: f32) -> (f32, bool) {
    let mut next = age;
    let alive = unsafe { h3_impact_decal_step_age(age, dt, lifespan, &mut next) != 0 };
    (next, alive)
}

pub fn eval_fade(
    age: f32,
    lifespan: f32,
    fade_time: f32,
    near_distance: f32,
    far_distance: f32,
    center: Vec3,
    cam_pos: Option<Vec3>,
) -> f32 {
    let c = [center.x, center.y, center.z];
    let cam = cam_pos.map(|v| [v.x, v.y, v.z]);
    unsafe {
        h3_impact_decal_eval_fade(
            age,
            lifespan,
            fade_time,
            near_distance,
            far_distance,
            c.as_ptr(),
            cam.as_ref().map_or(core::ptr::null(), |v| v.as_ptr()),
        )
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_floating_quad(
    sys_matrix: &ProjectionMatrix,
    sys_flags: u32,
    hit_point: Vec3,
    hit_normal: Vec3,
    half_width: f32,
    half_radius: f32,
    clamp_angle_deg: f32,
    cull_angle_deg: f32,
) -> Option<[DecalClipVertex; 4]> {
    let p = [hit_point.x, hit_point.y, hit_point.z];
    let n = [hit_normal.x, hit_normal.y, hit_normal.z];
    let mut quad = [DecalClipVertex::default(); 4];
    let ok = unsafe {
        h3_impact_decal_build_floating_quad(
            sys_matrix.as_ptr(),
            sys_flags,
            p.as_ptr(),
            n.as_ptr(),
            half_width,
            half_radius,
            clamp_angle_deg,
            cull_angle_deg,
            quad.as_mut_ptr(),
        )
    };
    (ok != 0).then_some(quad)
}

#[allow(clippy::too_many_arguments)]
pub fn clip_triangles(
    sys_matrix: &ProjectionMatrix,
    sys_flags: u32,
    half_width: f32,
    half_radius: f32,
    max_depth: f32,
    clamp_angle_deg: f32,
    cull_angle_deg: f32,
    tris_xyz: &[[f32; 9]],
    out: &mut [DecalClipVertex],
) -> usize {
    if tris_xyz.is_empty() || out.is_empty() {
        return 0;
    }
    let written = unsafe {
        h3_impact_decal_clip_triangles(
            sys_matrix.as_ptr(),
            sys_flags,
            half_width,
            half_radius,
            max_depth,
            clamp_angle_deg,
            cull_angle_deg,
            tris_xyz.as_ptr().cast::<f32>(),
            tris_xyz.len() as i32,
            out.as_mut_ptr(),
            out.len() as i32,
        )
    };
    written.max(0) as usize
}

pub fn segment_hits_tile(p1: [f32; 2], p2: [f32; 2]) -> bool {
    unsafe { h3_impact_decal_segment_hits_tile(p1.as_ptr(), p2.as_ptr()) != 0 }
}

// ---- WebAssembly / C ABI exports (`sim_impact_decal_*`) ----

thread_local! {
    static IN_F32: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static IN_I32: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static OUT_F32: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static SYS_MATRIX: Cell<ProjectionMatrix> = const {
        Cell::new([
            1.0,
            1.0, 0.0, 0.0,
            0.0, 1.0, 0.0,
            0.0, 0.0, 1.0,
            0.0, 0.0, 0.0,
        ])
    };
    static RNG_SEED: Cell<u32> = const { Cell::new(1) };
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_in_f32_ptr(len: usize) -> *mut f32 {
    IN_F32.with_borrow_mut(|buf| {
        if buf.len() < len {
            buf.resize(len, 0.0);
        }
        buf.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_in_i32_ptr(len: usize) -> *mut i32 {
    IN_I32.with_borrow_mut(|buf| {
        if buf.len() < len {
            buf.resize(len, 0);
        }
        buf.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_out_f32_ptr() -> *const f32 {
    OUT_F32.with_borrow(|buf| buf.as_ptr())
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_seed_set(seed: u32) {
    RNG_SEED.set(if seed == 0 { 1 } else { seed });
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_seed_get() -> u32 {
    RNG_SEED.get()
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_should_skip(skip_fraction: f32) -> i32 {
    let mut seed = RNG_SEED.get();
    let skip = unsafe { h3_impact_decal_should_skip(skip_fraction, &mut seed) };
    RNG_SEED.set(seed);
    skip
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_sample_delay(delay_min: f32, delay_max: f32) -> f32 {
    let mut seed = RNG_SEED.get();
    let delay = unsafe { h3_impact_decal_sample_delay(delay_min, delay_max, &mut seed) };
    RNG_SEED.set(seed);
    delay
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_resolve_direction(
    location_id: i32,
    part_flags: u32,
    nx: f32,
    ny: f32,
    nz: f32,
    has_dir: i32,
    dx: f32,
    dy: f32,
    dz: f32,
) {
    let n = [nx, ny, nz];
    let d = [dx, dy, dz];
    let mut out = [0.0f32; 3];
    unsafe {
        h3_impact_decal_resolve_direction(
            location_id,
            part_flags,
            n.as_ptr(),
            if has_dir != 0 {
                d.as_ptr()
            } else {
                core::ptr::null()
            },
            out.as_mut_ptr(),
        );
    }
    OUT_F32.with_borrow_mut(|buf| {
        if buf.len() < 3 {
            buf.resize(3, 0.0);
        }
        buf[0..3].copy_from_slice(&out);
    });
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_check_overlap(
    px: f32,
    py: f32,
    pz: f32,
    radius_max: f32,
    overlap_amount: f32,
    overlap_max_count: u32,
    existing_count: i32,
) -> i32 {
    if existing_count <= 0 {
        let p = [px, py, pz];
        return unsafe {
            h3_impact_decal_check_overlap(
                p.as_ptr(),
                radius_max,
                overlap_amount,
                overlap_max_count,
                core::ptr::null(),
                0,
            )
        };
    }
    let count = existing_count as usize;
    let p = [px, py, pz];
    IN_F32.with_borrow(|buf| {
        let usable = (buf.len() / 3).min(count);
        unsafe {
            h3_impact_decal_check_overlap(
                p.as_ptr(),
                radius_max,
                overlap_amount,
                overlap_max_count,
                if usable > 0 {
                    buf.as_ptr()
                } else {
                    core::ptr::null()
                },
                usable as i32,
            )
        }
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_build_system_projection(
    def_flags: u32,
    px: f32,
    py: f32,
    pz: f32,
    fx: f32,
    fy: f32,
    fz: f32,
    has_up: i32,
    ux: f32,
    uy: f32,
    uz: f32,
) -> u32 {
    let pt = [px, py, pz];
    let fwd = [fx, fy, fz];
    let up = [ux, uy, uz];
    let mut seed = RNG_SEED.get();
    let mut matrix = [0.0f32; 13];
    let mut sys_flags = 0u32;
    let mut rotation = 0.0f32;
    unsafe {
        h3_impact_decal_build_system_projection(
            def_flags,
            pt.as_ptr(),
            fwd.as_ptr(),
            if has_up != 0 {
                up.as_ptr()
            } else {
                core::ptr::null()
            },
            &mut seed,
            matrix.as_mut_ptr(),
            &mut sys_flags,
            &mut rotation,
        );
    }
    RNG_SEED.set(seed);
    SYS_MATRIX.set(matrix);
    OUT_F32.with_borrow_mut(|buf| {
        if buf.len() < 14 {
            buf.resize(14, 0.0);
        }
        buf[0..13].copy_from_slice(&matrix);
        buf[13] = rotation;
    });
    sys_flags
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_set_projection(
    scale: f32,
    fx: f32,
    fy: f32,
    fz: f32,
    lx: f32,
    ly: f32,
    lz: f32,
    ux: f32,
    uy: f32,
    uz: f32,
    px: f32,
    py: f32,
    pz: f32,
) {
    SYS_MATRIX.set([scale, fx, fy, fz, lx, ly, lz, ux, uy, uz, px, py, pz]);
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_sample_layer(
    radius_min: f32,
    radius_max: f32,
    decay_min: f32,
    decay_max: f32,
    lifespan_min: f32,
    lifespan_max: f32,
    bitmap_aspect: f32,
    has_sprite: i32,
    seq_count: i32,
) -> i32 {
    let mut seed = RNG_SEED.get();
    let mut out = [0.0f32; 8];
    IN_I32.with_borrow(|counts| {
        IN_F32.with_borrow(|bounds| {
            let valid_seq = if has_sprite != 0 && seq_count > 0 {
                let sc = (seq_count as usize).min(counts.len());
                let total_sprites: usize = counts[..sc]
                    .iter()
                    .map(|&n| n.max(0) as usize)
                    .sum();
                if sc > 0 && bounds.len() >= total_sprites * 4 && total_sprites > 0 {
                    sc as i32
                } else {
                    0
                }
            } else {
                0
            };
            unsafe {
                h3_impact_decal_sample_layer(
                    radius_min,
                    radius_max,
                    decay_min,
                    decay_max,
                    lifespan_min,
                    lifespan_max,
                    bitmap_aspect,
                    if valid_seq > 0 { 1 } else { 0 },
                    valid_seq,
                    if valid_seq > 0 {
                        counts.as_ptr()
                    } else {
                        core::ptr::null()
                    },
                    if valid_seq > 0 {
                        bounds.as_ptr()
                    } else {
                        core::ptr::null()
                    },
                    &mut seed,
                    out.as_mut_ptr(),
                );
            }
        });
    });
    RNG_SEED.set(seed);
    OUT_F32.with_borrow_mut(|buf| {
        if buf.len() < 8 {
            buf.resize(8, 0.0);
        }
        buf[0..8].copy_from_slice(&out);
    });
    1
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_clip_triangles(
    sys_flags: u32,
    half_width: f32,
    half_radius: f32,
    max_depth: f32,
    clamp_angle_deg: f32,
    cull_angle_deg: f32,
    su0: f32,
    sv0: f32,
    sdu: f32,
    sdv: f32,
    u_tiles: f32,
    v_tiles: f32,
    tri_count: i32,
    max_out_verts: i32,
) -> i32 {
    if tri_count <= 0 || max_out_verts <= 0 {
        return 0;
    }
    let mat = SYS_MATRIX.get();
    let sprite_uv = [su0, sv0, sdu, sdv];
    let max_verts = max_out_verts as usize;
    let needed_floats = max_verts * GPU_VERTEX_FLOATS;
    IN_F32.with_borrow(|tris| {
        let usable_tris = (tris.len() / 9).min(tri_count as usize);
        if usable_tris == 0 {
            return 0;
        }
        OUT_F32.with_borrow_mut(|out| {
            if out.len() < needed_floats {
                out.resize(needed_floats, 0.0);
            }
            unsafe {
                h3_impact_decal_clip_triangles_gpu(
                    mat.as_ptr(),
                    sys_flags,
                    half_width,
                    half_radius,
                    max_depth,
                    clamp_angle_deg,
                    cull_angle_deg,
                    sprite_uv.as_ptr(),
                    u_tiles,
                    v_tiles,
                    tris.as_ptr(),
                    usable_tris as i32,
                    out.as_mut_ptr().cast::<DecalGpuVertex>(),
                    max_verts as i32,
                )
            }
        })
    })
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_build_floating_quad(
    sys_flags: u32,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    half_width: f32,
    half_radius: f32,
    clamp_angle_deg: f32,
    cull_angle_deg: f32,
    su0: f32,
    sv0: f32,
    sdu: f32,
    sdv: f32,
    u_tiles: f32,
    v_tiles: f32,
) -> i32 {
    let mat = SYS_MATRIX.get();
    let hit_point = [px, py, pz];
    let hit_normal = [nx, ny, nz];
    let sprite_uv = [su0, sv0, sdu, sdv];
    let needed_floats = 6 * GPU_VERTEX_FLOATS;
    OUT_F32.with_borrow_mut(|out| {
        if out.len() < needed_floats {
            out.resize(needed_floats, 0.0);
        }
        unsafe {
            h3_impact_decal_build_floating_quad_gpu(
                mat.as_ptr(),
                sys_flags,
                hit_point.as_ptr(),
                hit_normal.as_ptr(),
                half_width,
                half_radius,
                clamp_angle_deg,
                cull_angle_deg,
                sprite_uv.as_ptr(),
                u_tiles,
                v_tiles,
                out.as_mut_ptr().cast::<DecalGpuVertex>(),
            )
        }
    })
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_step_age(age: f32, dt: f32, lifespan: f32) -> i32 {
    let mut next = age;
    let alive = unsafe { h3_impact_decal_step_age(age, dt, lifespan, &mut next) };
    let age_norm = if lifespan > 0.0 {
        (next / lifespan).clamp(0.0, 1.0)
    } else {
        1.0
    };
    OUT_F32.with_borrow_mut(|buf| {
        if buf.len() < 2 {
            buf.resize(2, 0.0);
        }
        buf[0] = next;
        buf[1] = age_norm;
    });
    alive
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_eval_fade(
    age: f32,
    lifespan: f32,
    fade_time: f32,
    near_distance: f32,
    far_distance: f32,
    cx: f32,
    cy: f32,
    cz: f32,
    has_cam: i32,
    camx: f32,
    camy: f32,
    camz: f32,
) -> f32 {
    let center = [cx, cy, cz];
    let cam = [camx, camy, camz];
    unsafe {
        h3_impact_decal_eval_fade(
            age,
            lifespan,
            fade_time,
            near_distance,
            far_distance,
            center.as_ptr(),
            if has_cam != 0 {
                cam.as_ptr()
            } else {
                core::ptr::null()
            },
        )
    }
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_decal_eval_scalar_fn(
    fn_type: i32,
    input: f32,
    part_count: i32,
    clamp_unit: i32,
    constant: i32,
    lower: f32,
    upper: f32,
) -> f32 {
    let pc = part_count.max(0) as usize;
    IN_I32.with_borrow(|types| {
        IN_F32.with_borrow(|data| {
            let valid = pc > 0 && types.len() >= pc && data.len() >= pc * 5;
            unsafe {
                h3_impact_decal_eval_scalar_function(
                    fn_type,
                    input,
                    if valid { pc as i32 } else { 0 },
                    if valid { types.as_ptr() } else { core::ptr::null() },
                    if valid { data.as_ptr() } else { core::ptr::null() },
                    if valid {
                        data.as_ptr().add(pc)
                    } else {
                        core::ptr::null()
                    },
                    clamp_unit,
                    constant,
                    lower,
                    upper,
                )
            }
        })
    })
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_eval_color_fn(
    fn_type: i32,
    input: f32,
    part_count: i32,
    clamp_unit: i32,
    color_count: i32,
) -> i32 {
    let pc = part_count.max(0) as usize;
    let cc = color_count.max(0) as usize;
    let mut rgb = [1.0f32; 3];
    IN_I32.with_borrow(|types| {
        IN_F32.with_borrow(|data| {
            let valid_parts = pc > 0 && types.len() >= pc && data.len() >= pc * 5;
            let color_off = pc * 5;
            let valid_colors = cc > 0 && data.len() >= color_off + cc * 3;
            unsafe {
                h3_impact_decal_eval_color_function(
                    fn_type,
                    input,
                    if valid_parts { pc as i32 } else { 0 },
                    if valid_parts {
                        types.as_ptr()
                    } else {
                        core::ptr::null()
                    },
                    if valid_parts {
                        data.as_ptr()
                    } else {
                        core::ptr::null()
                    },
                    if valid_parts {
                        data.as_ptr().add(pc)
                    } else {
                        core::ptr::null()
                    },
                    clamp_unit,
                    if valid_colors { cc as i32 } else { 0 },
                    if valid_colors {
                        data.as_ptr().add(color_off)
                    } else {
                        core::ptr::null()
                    },
                    rgb.as_mut_ptr(),
                );
            }
        });
    });
    OUT_F32.with_borrow_mut(|out| {
        if out.len() < 3 {
            out.resize(3, 0.0);
        }
        out[0..3].copy_from_slice(&rgb);
    });
    1
}

#[no_mangle]
pub extern "C" fn sim_impact_decal_segment_hits_tile(x1: f32, y1: f32, x2: f32, y2: f32) -> i32 {
    let p1 = [x1, y1];
    let p2 = [x2, y2];
    unsafe { h3_impact_decal_segment_hits_tile(p1.as_ptr(), p2.as_ptr()) }
}
