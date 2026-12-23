//! Halo 3 impact particle runtime bindings backed by direct `@source` C++ routines
//! in `crates/h3-sim/native/impact_particles.cpp.in`.
//!
//! Loads the `H3IP` binary pack produced by `tools/impact_particles.py` and exposes
//! both Rust and WebAssembly FFI entry points accepting hit effect path (backslashes
//! without extension), world position, surface normal, incoming direction, timestamp,
//! and deterministic seed.

use std::cell::RefCell;
use std::ffi::c_void;
use std::slice;

pub const RENDER_STRIDE: usize = 24;
const MAGIC: [u8; 4] = *b"H3IP";
const VERSION: u32 = 2;
const HEADER_SIZE: usize = 72;
const EFFECT_SIZE: usize = 20;
const EVENT_SIZE: usize = 28;
const PS_SIZE: usize = 44;
const EMITTER_SIZE: usize = 456;
const CONTROLLER_SIZE: usize = 72;
const PARTICLE_SIZE: usize = 184;

#[repr(C)]
struct PackView {
    effects: *const u8,
    effect_count: u32,
    events: *const u8,
    event_count: u32,
    ps: *const u8,
    ps_count: u32,
    emitters: *const u8,
    emitter_count: u32,
    controllers: *const u8,
    controller_count: u32,
    particles: *const u8,
    particle_count: u32,
    fn_blobs: *const u8,
    fn_blob_len: u32,
}

#[no_mangle]
pub extern "C" fn h3_ip_sinf(x: f32) -> f32 {
    x.sin()
}
#[no_mangle]
pub extern "C" fn h3_ip_cosf(x: f32) -> f32 {
    x.cos()
}
#[no_mangle]
pub extern "C" fn h3_ip_atan2f(y: f32, x: f32) -> f32 {
    y.atan2(x)
}
#[no_mangle]
pub extern "C" fn h3_ip_asinf(x: f32) -> f32 {
    x.asin()
}
#[no_mangle]
pub extern "C" fn h3_ip_acosf(x: f32) -> f32 {
    x.acos()
}
#[no_mangle]
pub extern "C" fn h3_ip_logf(x: f32) -> f32 {
    x.ln()
}
#[no_mangle]
pub extern "C" fn h3_ip_expf(x: f32) -> f32 {
    x.exp()
}
#[no_mangle]
pub extern "C" fn h3_ip_powf(x: f32, y: f32) -> f32 {
    x.powf(y)
}
#[no_mangle]
pub extern "C" fn h3_ip_floorf(x: f32) -> f32 {
    x.floor()
}
#[no_mangle]
pub extern "C" fn h3_ip_fmodf(x: f32, y: f32) -> f32 {
    if y == 0.0 {
        0.0
    } else {
        x % y
    }
}

extern "C" {
    fn h3_ip_pool_size() -> u32;
    fn h3_ip_bind_pack(pool: *mut c_void, view: *const PackView);
    fn h3_ip_set_view(pool: *mut c_void, x: f32, y: f32, z: f32, fov_scale: f32);
    fn h3_ip_set_probe(pool: *mut c_void, r: f32, g: f32, b: f32);
    fn h3_ip_reset(pool: *mut c_void);
    fn h3_ip_spawn_effect(
        pool: *mut c_void,
        effect_index: u32,
        px: f32,
        py: f32,
        pz: f32,
        nx: f32,
        ny: f32,
        nz: f32,
        dx: f32,
        dy: f32,
        dz: f32,
        timestamp: f32,
        seed: u32,
        scale_a: f32,
        scale_b: f32,
    ) -> i32;
    fn h3_ip_follow(
        pool: *mut c_void,
        poses: *const crate::projectile_effects::ParticlePose,
        count: u32,
        time: f32,
    );
    fn h3_ip_step(pool: *mut c_void, timestamp: f32) -> u32;
    fn h3_ip_render_ptr(pool: *const c_void) -> *const f32;
    fn h3_ip_render_count(pool: *const c_void) -> u32;
    fn h3_ip_live_particle_count(pool: *const c_void) -> u32;
    fn h3_ip_attached_model(
        pool: *mut c_void,
        effect: u32,
        layer: u32,
        age: f32,
        distance: f32,
        near_cut: f32,
        near_range: f32,
        far_cut: f32,
        far_range: f32,
    ) -> *const f32;
}

struct PackState {
    // Heap-allocated pack bytes and RuntimePool (zero static BSS bloat in wasm).
    _data: Box<[u8]>,
    pool: Box<[u64]>,
    effect_paths: Vec<String>,
    poses: Vec<crate::projectile_effects::ParticlePose>,
    previous: Vec<crate::projectile_effects::ParticlePose>,
}

impl PackState {
    fn pool_ptr(&self) -> *const c_void {
        self.pool.as_ptr() as *const c_void
    }
    fn pool_mut_ptr(&mut self) -> *mut c_void {
        self.pool.as_mut_ptr() as *mut c_void
    }
}

thread_local! {
    static PACK: RefCell<Option<PackState>> = const { RefCell::new(None) };
}

fn read_u32(bytes: &[u8], off: usize) -> Option<u32> {
    let end = off.checked_add(4)?;
    let arr: [u8; 4] = bytes.get(off..end)?.try_into().ok()?;
    Some(u32::from_le_bytes(arr))
}

fn normalize_effect_path(raw: &str) -> String {
    let mut s = raw.trim().replace('/', "\\");
    s.make_ascii_lowercase();
    if let Some(stripped) = s.strip_suffix(".effect") {
        s.truncate(stripped.len());
    }
    s
}

pub fn init(bytes: &[u8]) -> Result<u32, &'static str> {
    if bytes.len() < HEADER_SIZE {
        return Err("H3IP buffer shorter than header");
    }
    if bytes[0..4] != MAGIC {
        return Err("Invalid H3IP magic");
    }
    let version = read_u32(bytes, 4).ok_or("Missing H3IP version")?;
    if version != VERSION {
        return Err("Unsupported H3IP version");
    }

    let effect_count = read_u32(bytes, 8).ok_or("Bad header")? as usize;
    let event_count = read_u32(bytes, 12).ok_or("Bad header")? as usize;
    let ps_count = read_u32(bytes, 16).ok_or("Bad header")? as usize;
    let emitter_count = read_u32(bytes, 20).ok_or("Bad header")? as usize;
    let controller_count = read_u32(bytes, 24).ok_or("Bad header")? as usize;
    let particle_count = read_u32(bytes, 28).ok_or("Bad header")? as usize;
    let path_bytes_len = read_u32(bytes, 32).ok_or("Bad header")? as usize;
    let fn_blob_len = read_u32(bytes, 36).ok_or("Bad header")? as usize;

    let off_effects = read_u32(bytes, 40).ok_or("Bad header")? as usize;
    let off_events = read_u32(bytes, 44).ok_or("Bad header")? as usize;
    let off_ps = read_u32(bytes, 48).ok_or("Bad header")? as usize;
    let off_emitters = read_u32(bytes, 52).ok_or("Bad header")? as usize;
    let off_controllers = read_u32(bytes, 56).ok_or("Bad header")? as usize;
    let off_particles = read_u32(bytes, 60).ok_or("Bad header")? as usize;
    let off_paths = read_u32(bytes, 64).ok_or("Bad header")? as usize;
    let off_fn = read_u32(bytes, 68).ok_or("Bad header")? as usize;

    let check = |off: usize, count: usize, stride: usize| -> Result<(), &'static str> {
        if off & 3 != 0 {
            return Err("Unaligned H3IP section");
        }
        let size = count.checked_mul(stride).ok_or("Section overflow")?;
        let end = off.checked_add(size).ok_or("Section overflow")?;
        if end > bytes.len() {
            return Err("Truncated H3IP section");
        }
        Ok(())
    };

    check(off_effects, effect_count, EFFECT_SIZE)?;
    check(off_events, event_count, EVENT_SIZE)?;
    check(off_ps, ps_count, PS_SIZE)?;
    check(off_emitters, emitter_count, EMITTER_SIZE)?;
    check(off_controllers, controller_count, CONTROLLER_SIZE)?;
    check(off_particles, particle_count, PARTICLE_SIZE)?;
    check(off_paths, path_bytes_len, 1)?;
    check(off_fn, fn_blob_len, 1)?;

    // Copy into 4-byte-aligned owned Vec<u32> -> Box<[u8]> so C++ struct pointers are aligned.
    let aligned_words = bytes.len().div_ceil(4);
    let mut aligned = vec![0u32; aligned_words];
    let dst =
        unsafe { slice::from_raw_parts_mut(aligned.as_mut_ptr() as *mut u8, aligned_words * 4) };
    dst[..bytes.len()].copy_from_slice(bytes);
    let boxed: Box<[u8]> = dst[..bytes.len()].to_vec().into_boxed_slice();
    // Ensure base pointer alignment (Rust global allocator aligns allocations >= 8 bytes to >= 8).
    if (boxed.as_ptr() as usize) & 3 != 0 {
        return Err("Unaligned allocation");
    }

    let mut effect_paths = Vec::with_capacity(effect_count);
    for i in 0..effect_count {
        let base = off_effects + i * EFFECT_SIZE;
        let p_off = read_u32(&boxed, base).ok_or("Bad effect")? as usize;
        let p_len = read_u32(&boxed, base + 4).ok_or("Bad effect")? as usize;
        let start = off_paths.checked_add(p_off).ok_or("Bad path offset")?;
        let end = start.checked_add(p_len).ok_or("Bad path len")?;
        let s = std::str::from_utf8(boxed.get(start..end).ok_or("Path OOB")?)
            .map_err(|_| "Invalid UTF-8 path")?;
        effect_paths.push(s.to_owned());
    }

    let base_ptr = boxed.as_ptr();
    let view = PackView {
        effects: unsafe { base_ptr.add(off_effects) },
        effect_count: effect_count as u32,
        events: unsafe { base_ptr.add(off_events) },
        event_count: event_count as u32,
        ps: unsafe { base_ptr.add(off_ps) },
        ps_count: ps_count as u32,
        emitters: unsafe { base_ptr.add(off_emitters) },
        emitter_count: emitter_count as u32,
        controllers: unsafe { base_ptr.add(off_controllers) },
        controller_count: controller_count as u32,
        particles: unsafe { base_ptr.add(off_particles) },
        particle_count: particle_count as u32,
        fn_blobs: unsafe { base_ptr.add(off_fn) },
        fn_blob_len: fn_blob_len as u32,
    };

    let pool_bytes = unsafe { h3_ip_pool_size() } as usize;
    let mut pool = vec![0u64; pool_bytes.div_ceil(8)].into_boxed_slice();
    let pool_ptr = pool.as_mut_ptr() as *mut c_void;
    unsafe { h3_ip_bind_pack(pool_ptr, &view) };

    PACK.with_borrow_mut(|slot| {
        *slot = Some(PackState {
            _data: boxed,
            pool,
            effect_paths,
            poses: Vec::new(),
            previous: Vec::new(),
        });
    });

    Ok(effect_count as u32)
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_set_view(x: f32, y: f32, z: f32, fov_scale: f32) {
    if ![x, y, z, fov_scale].iter().all(|v| v.is_finite()) {
        return;
    }
    PACK.with_borrow_mut(|slot| {
        if let Some(s) = slot.as_mut() {
            unsafe { h3_ip_set_view(s.pool_mut_ptr(), x, y, z, fov_scale) };
        }
    });
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_set_probe(r: f32, g: f32, b: f32) {
    if !r.is_finite() || !g.is_finite() || !b.is_finite() {
        return;
    }
    PACK.with_borrow_mut(|slot| {
        if let Some(s) = slot.as_mut() {
            unsafe { h3_ip_set_probe(s.pool_mut_ptr(), r, g, b) };
        }
    });
}

pub fn reset() {
    PACK.with_borrow_mut(|slot| {
        if let Some(s) = slot.as_mut() {
            unsafe { h3_ip_reset(s.pool_mut_ptr()) };
            s.poses.clear();
            s.previous.clear();
        }
    });
}

pub fn effect_count() -> u32 {
    PACK.with_borrow(|slot| slot.as_ref().map_or(0, |s| s.effect_paths.len() as u32))
}

pub fn lookup(path: &str) -> Option<u32> {
    let key = normalize_effect_path(path);
    PACK.with_borrow(|slot| {
        let state = slot.as_ref()?;
        state
            .effect_paths
            .binary_search_by(|entry| entry.as_str().cmp(key.as_str()))
            .ok()
            .map(|idx| idx as u32)
    })
}

#[allow(clippy::too_many_arguments)]
pub fn spawn(
    path: &str,
    position: [f32; 3],
    normal: [f32; 3],
    direction: [f32; 3],
    timestamp: f32,
    seed: u32,
) -> i32 {
    let Some(index) = lookup(path) else {
        return -1;
    };
    spawn_index(index, position, normal, direction, timestamp, seed)
}

pub fn spawn_index(
    effect_index: u32,
    position: [f32; 3],
    normal: [f32; 3],
    direction: [f32; 3],
    timestamp: f32,
    seed: u32,
) -> i32 {
    spawn_scaled(
        effect_index,
        position,
        normal,
        direction,
        timestamp,
        seed,
        [1.; 2],
    )
}

fn spawn_scaled(
    effect_index: u32,
    position: [f32; 3],
    normal: [f32; 3],
    direction: [f32; 3],
    timestamp: f32,
    seed: u32,
    scales: [f32; 2],
) -> i32 {
    if !scales.iter().all(|v| v.is_finite())
        || !position.iter().all(|v| v.is_finite())
        || !normal.iter().all(|v| v.is_finite())
        || !direction.iter().all(|v| v.is_finite())
        || !timestamp.is_finite()
    {
        return -2;
    }
    PACK.with_borrow_mut(|slot| {
        let Some(s) = slot.as_mut() else {
            return -1;
        };
        unsafe {
            h3_ip_spawn_effect(
                s.pool_mut_ptr(),
                effect_index,
                position[0],
                position[1],
                position[2],
                normal[0],
                normal[1],
                normal[2],
                direction[0],
                direction[1],
                direction[2],
                timestamp,
                seed,
                scales[0],
                scales[1],
            )
        }
    })
}

/// Refresh attachment matrices before the next pulse. This is read-only
/// with respect to the simulation, including its deterministic RNG state.
pub(crate) fn follow(sim: &crate::game::Simulation, alpha: f32, time: f32) -> u32 {
    PACK.with_borrow_mut(|slot| {
        let Some(s) = slot.as_mut() else {
            return 0;
        };
        if !time.is_finite() {
            return 0;
        }
        std::mem::swap(&mut s.poses, &mut s.previous);
        s.poses.clear();
        crate::projectile_effects::collect_particles(
            sim,
            alpha,
            &s.effect_paths,
            &s.previous,
            &mut s.poses,
        );
        if !s.previous.is_empty() || !s.poses.is_empty() {
            unsafe {
                h3_ip_follow(
                    s.pool_mut_ptr(),
                    s.poses.as_ptr(),
                    s.poses.len() as u32,
                    time,
                );
            }
        }
        s.poses.len() as u32
    })
}

pub fn step(timestamp: f32) -> u32 {
    if !timestamp.is_finite() {
        return render_count();
    }
    PACK.with_borrow_mut(|slot| {
        let Some(s) = slot.as_mut() else {
            return 0;
        };
        unsafe { h3_ip_step(s.pool_mut_ptr(), timestamp) }
    })
}

pub fn render_count() -> u32 {
    PACK.with_borrow(|slot| {
        let Some(s) = slot.as_ref() else {
            return 0;
        };
        unsafe { h3_ip_render_count(s.pool_ptr()) }
    })
}

pub fn live_count() -> u32 {
    PACK.with_borrow(|slot| {
        let Some(s) = slot.as_ref() else {
            return 0;
        };
        unsafe { h3_ip_live_particle_count(s.pool_ptr()) }
    })
}

pub fn render_ptr() -> *const f32 {
    PACK.with_borrow(|slot| {
        let Some(s) = slot.as_ref() else {
            return std::ptr::null();
        };
        unsafe { h3_ip_render_ptr(s.pool_ptr()) }
    })
}

/// One borrowed model row, valid until the next call or pool reload.
#[no_mangle]
pub extern "C" fn sim_impact_particles_attached(
    effect: u32,
    layer: u32,
    age: f32,
    distance: f32,
    near_cut: f32,
    near_range: f32,
    far_cut: f32,
    far_range: f32,
) -> *const f32 {
    PACK.with_borrow_mut(|slot| {
        let Some(s) = slot.as_mut() else {
            return std::ptr::null();
        };
        unsafe {
            h3_ip_attached_model(
                s.pool_mut_ptr(),
                effect,
                layer,
                age,
                distance,
                near_cut,
                near_range,
                far_cut,
                far_range,
            )
        }
    })
}

pub fn render_slice() -> Vec<f32> {
    let count = render_count() as usize;
    let ptr = render_ptr();
    if count == 0 || ptr.is_null() {
        return Vec::new();
    }
    unsafe { slice::from_raw_parts(ptr, count * RENDER_STRIDE) }.to_vec()
}

// --- WebAssembly / C ABI exports ---

#[no_mangle]
pub extern "C" fn sim_impact_particles_init(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len == 0 {
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(ptr, len) };
    match init(bytes) {
        Ok(n) => n as i32,
        Err(_) => -2,
    }
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_reset() {
    reset();
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_effect_count() -> u32 {
    effect_count()
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_lookup(path_ptr: *const u8, path_len: usize) -> i32 {
    if path_ptr.is_null() || path_len == 0 {
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(path_ptr, path_len) };
    let Ok(s) = std::str::from_utf8(bytes) else {
        return -1;
    };
    lookup(s).map_or(-1, |idx| idx as i32)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_particles_spawn(
    path_ptr: *const u8,
    path_len: usize,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    timestamp: f32,
    seed: u32,
) -> i32 {
    if path_ptr.is_null() || path_len == 0 {
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(path_ptr, path_len) };
    let Ok(s) = std::str::from_utf8(bytes) else {
        return -1;
    };
    spawn(s, [px, py, pz], [nx, ny, nz], [dx, dy, dz], timestamp, seed)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_particles_spawn_index(
    effect_index: u32,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    timestamp: f32,
    seed: u32,
) -> i32 {
    spawn_index(
        effect_index,
        [px, py, pz],
        [nx, ny, nz],
        [dx, dy, dz],
        timestamp,
        seed,
    )
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impact_particles_spawn_scaled(
    effect_index: u32,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    timestamp: f32,
    seed: u32,
    scale_a: f32,
    scale_b: f32,
) -> i32 {
    spawn_scaled(
        effect_index,
        [px, py, pz],
        [nx, ny, nz],
        [dx, dy, dz],
        timestamp,
        seed,
        [scale_a, scale_b],
    )
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_step(timestamp: f32) -> u32 {
    step(timestamp)
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_render_ptr() -> *const f32 {
    render_ptr()
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_render_count() -> u32 {
    render_count()
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_live_count() -> u32 {
    live_count()
}

#[no_mangle]
pub extern "C" fn sim_impact_particles_render_stride() -> u32 {
    RENDER_STRIDE as u32
}
