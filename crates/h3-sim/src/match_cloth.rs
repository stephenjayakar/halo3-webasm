//! Flag widget storage. The cloth is generated once per viewer and never
//! participates in collision, scores, replicated actions or the game RNG.
use std::cell::RefCell;

const TAG_BYTES: usize = 4032;
const OBJECT_FLOATS: usize = 18;
const MAX_FLAGS: usize = 8;

unsafe extern "C" {
    fn h3_cloth_bytes() -> u32;
    fn h3_cloth_init(state: *mut u64, tag: *const u32, seed: u32) -> bool;
    fn h3_cloth_frame(
        state: *mut u64,
        tick: i32,
        mask: u32,
        x: f32,
        y: f32,
        z: f32,
        fov_scale: f32,
    ) -> *const f32;
}

// The wind and pole-angle routines explicitly call the double-precision
// math functions, then narrow their results. Provide those through libm.
#[no_mangle]
pub extern "C" fn h3_cloth_sin(v: f64) -> f64 {
    v.sin()
}
#[no_mangle]
pub extern "C" fn h3_cloth_cos(v: f64) -> f64 {
    v.cos()
}
#[no_mangle]
pub extern "C" fn h3_cloth_acos(v: f64) -> f64 {
    v.acos()
}

thread_local! {
    static TAG: RefCell<[u32; TAG_BYTES/4]> = const { RefCell::new([0; TAG_BYTES/4]) };
    static STATE: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn sim_cloth_tag_ptr() -> *mut u32 {
    TAG.with(|v| v.borrow_mut().as_mut_ptr())
}

/// Returns interleaved object inputs, each center, velocity and four marker
/// points. Either the tag is valid and all eight slots exist, or zero.
#[no_mangle]
pub extern "C" fn sim_cloth_reset(seed: u32) -> *mut f32 {
    STATE.with(|storage| {
        let mut state = storage.borrow_mut();
        let bytes = unsafe { h3_cloth_bytes() } as usize;
        assert!(bytes >= MAX_FLAGS * OBJECT_FLOATS * 4);
        state.resize(bytes.div_ceil(8), 0);
        if unsafe { h3_cloth_init(state.as_mut_ptr(), sim_cloth_tag_ptr(), seed) } {
            state.as_mut_ptr().cast()
        } else {
            state.clear();
            std::ptr::null_mut()
        }
    })
}

#[no_mangle]
pub extern "C" fn sim_cloth_frame(
    tick: i32,
    mask: u32,
    x: f32,
    y: f32,
    z: f32,
    fov_scale: f32,
) -> *const f32 {
    STATE.with(|storage| {
        let mut state = storage.borrow_mut();
        if state.is_empty() || mask >= (1 << MAX_FLAGS) {
            return std::ptr::null();
        }
        unsafe { h3_cloth_frame(state.as_mut_ptr(), tick, mask, x, y, z, fov_scale) }
    })
}
