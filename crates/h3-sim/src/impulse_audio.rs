//! Web Audio boundary for sound_manager.cpp. A set contains voices of one
//! definition with no parent object, in channel order.
use std::cell::Cell;

unsafe extern "C" {
    fn h3_impulse_distance(silence: f32, attack: f32, min: f32, max: f32, distance: f32) -> f32;
    fn h3_impulse_sample(
        seed: u32, volume: f32, skip: f32, db: f32, variation: f32, low: f32, high: f32,
        pitch_low: i32, pitch_high: i32, cents_low: i32, cents_high: i32, result: *mut f32,
    ) -> u32;
    fn h3_impulse_choose(ages: *const i32, count: i32, limit: i32, preempt: i32) -> i32;
}

#[no_mangle]
pub extern "C" fn sim_impulse_distance(silence: f32, attack: f32, min: f32, max: f32, distance: f32) -> f32 {
    unsafe { h3_impulse_distance(silence, attack, min, max, distance) }
}

thread_local! { static AGES: Cell<[i32;16]> = const { Cell::new([0;16]) }; }

#[no_mangle]
pub extern "C" fn sim_impulse_ages_ptr() -> *mut i32 {
    AGES.with(|ages| ages.as_ptr().cast())
}

/// NONE rejects the request, count adds a free channel, any other index
/// replaces a voice that has passed the sound class preemption time.
#[no_mangle]
pub extern "C" fn sim_impulse_choose(count: i32, limit: i32, preempt: i32) -> i32 {
    AGES.with(|ages| {
        let age = ages.get();
        if age.iter().any(|&x| x == i32::MIN) { return -1; }
        unsafe { h3_impulse_choose(age.as_ptr(), count, limit, preempt) }
    })
}

// Browser AudioContext clocks and random seeds are independent of the
// deterministic simulation. Result lanes are linear gain and pitch in cents.
thread_local! { static SAMPLE: Cell<[f32;2]> = const { Cell::new([0.;2]) }; }

#[no_mangle]
pub extern "C" fn sim_impulse_sample_ptr() -> *const f32 {
    SAMPLE.with(|result| result.as_ptr().cast())
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_impulse_sample(
    seed: u32, volume: f32, skip: f32, db: f32, variation: f32, low: f32, high: f32,
    pitch_low: i32, pitch_high: i32, cents_low: i32, cents_high: i32,
) -> u32 {
    SAMPLE.with(|result| unsafe {
        h3_impulse_sample(seed, volume, skip, db, variation, low, high,
            pitch_low, pitch_high, cents_low, cents_high, result.as_ptr().cast())
    })
}

#[no_mangle]
pub extern "C" fn h3_impulse_log10(x: f64) -> f64 { x.log10() }

#[no_mangle]
pub extern "C" fn h3_impulse_exp(x: f64) -> f64 { x.exp() }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn play_skip_gain_and_pitch_follow_the_cache_definitions() {
        // Fence chance = 0.6. First LCG draw from seed 1 is 0.236.
        let first = sim_impulse_sample(1, 1., 0.6, -6., 0., 0., 0., -200, -200, 0, 0);
        assert_eq!(first, 1015568748);
        assert_eq!(SAMPLE.with(Cell::get), [0.;2]);
        // Processed bullet_impact_metal_thick varies from -3 to -9 dB.
        let next = sim_impulse_sample(1, 1., 0., -3., -6., 0., 0., -200, 200, 0, 0);
        assert_eq!(next, 2165703038);
        let [gain, pitch] = SAMPLE.with(Cell::get);
        let db = -3. - 6. * (1586005467u32 >> 16) as f32 / 65535.;
        assert!((gain - 10_f32.powf(db / 20.)).abs() < 0.000001);
        assert!((pitch - (-200. + 400. * (next >> 16) as f32 / 65535.)).abs() < 0.0001);
        // glass_small: interpolate the two linear gains, not their dB values.
        sim_impulse_sample(1, 0.5, 0., -3., 0., -12., 0., 0, 0, 200, 600);
        let [gain, pitch] = SAMPLE.with(Cell::get);
        assert!((gain - 10_f32.powf(-0.15) * (10_f32.powf(-0.6) + 1.) * 0.5).abs() < 0.000001);
        assert_eq!(pitch, 400.);
    }

    #[test]
    fn distant_explosion_reaches_full_gain_after_attack() {
        let sample = |d| sim_impulse_distance(15., 40., 45., 100., d);
        assert_eq!(sample(15.), 0.);
        assert!((0.0..1.0).contains(&sample(25.)));
        assert_eq!(sample(40.), 1.);
        assert_eq!(sample(45.), 1.);
        assert_eq!(sample(100.), 0.);
    }

    #[test]
    fn start_independent_impulses_then_preempt_oldest_eligible_voice() {
        AGES.with(|ages| ages.set([199;16]));
        assert_eq!(sim_impulse_choose(3, 4, 200), 3);
        assert_eq!(sim_impulse_choose(4, 4, 200), -1);
        AGES.with(|ages| {
            let mut a = [0;16];
            a[2] = 200;
            ages.set(a);
            assert_eq!(sim_impulse_choose(4, 4, 200), 2);
            a[3] = 235;
            ages.set(a);
            assert_eq!(sim_impulse_choose(4, 4, 200), 3);
        });
        assert_eq!(sim_impulse_choose(17, 4, 200), -1);
    }
}
