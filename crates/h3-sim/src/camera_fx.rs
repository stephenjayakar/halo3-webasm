//! One instance of camera_fx_values.h::c_exposure per local view, independent
//! of gameplay. WebGL supplies the delayed 1x1 exposure surface to this ABI.
use std::cell::RefCell;
use std::ffi::c_long;

#[repr(C)]
struct Exposure {
    index: c_long,
    surface: c_long,
    previous: f32,
    current: f32,
    timer: f32,
    samples: [f32; 60],
    next_index: c_long,
}

thread_local! {
    static EXPOSURE: RefCell<Exposure> = const { RefCell::new(Exposure {
        index: -1, surface: -1, previous: 0., current: 0., timer: 0., samples:[0.;60], next_index:0,
    }) };
}

extern "C" {
    fn h3_exposure_start(state: *mut Exposure, ev:f32);
    fn h3_exposure_tick(state: *mut Exposure, log_light:f32, previous:f32, flags:u32,
        value:f32,adjust:f32,min:f32,max:f32,blend:f32,delay:f32,instant:bool) -> f32;
    fn h3_exposure_scale(ev:f32) -> f32;
}

#[no_mangle]
pub extern "C" fn sim_exposure_start(ev: f32) {
    EXPOSURE.with_borrow_mut(|e| unsafe { h3_exposure_start(e,ev) });
}

#[no_mangle]
pub extern "C" fn sim_exposure_scale(ev: f32) -> f32 {
    unsafe { h3_exposure_scale(ev) }
}

#[no_mangle]
pub extern "C" fn sim_exposure_tick(log_light:f32, previous:f32, flags:u32, value:f32,
    adjustment:f32, min:f32,max:f32,blend:f32,delay:f32,instant:bool) -> f32 {
    EXPOSURE.with_borrow_mut(|e| {
        if !log_light.is_finite() || !previous.is_finite() { return e.current; }
        unsafe { h3_exposure_tick(e,log_light,previous,flags,value,adjustment,min,max,blend,delay,instant) }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delayed_measurement_and_display_scale() {
        sim_exposure_start(1.25);
        assert!((sim_exposure_scale(2.5)-3.7869).abs()<0.0001);
        let first=sim_exposure_tick(-2.,0.,20,0.,0.045,1.25,2.5,0.02,1./30.,false);
        assert!((first-(1.25 + (2.045-1.25)*0.02)).abs()<1e-5);
        assert_eq!(sim_exposure_tick(f32::NAN,0.,20,0.,0.045,1.25,2.5,0.02,1./30.,false),first);
        sim_exposure_start(0.);
        assert_eq!(sim_exposure_tick(-3.,0.,20,0.,0.045,1.25,2.5,0.02,1./30.,true),2.25);
    }

    #[test]
    fn history_wrap_and_reset() {
        let step=|log| sim_exposure_tick(log,1.,4,0.,0.,0.,2.,0.05,0.5,false);
        sim_exposure_start(1.);
        for _ in 1..15 {assert_eq!(step(-1.),1.);}
        let mut ev=step(-1.);
        assert!(ev>1.);
        for _ in 0..129 {ev=step(-1.);}
        assert!(ev>1.8 && ev<=2.);
        for _ in 1..15 {assert_eq!(step(2.),ev);}
        assert!(step(2.)<ev);
        sim_exposure_start(1.);
        assert_eq!(step(-1.),1.);
    }
}
