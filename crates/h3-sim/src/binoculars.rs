//! Source-ported Spartan binoculars CHUD state and external-input evaluation:
//! - `source/interface/chud/chud.cpp` (unit misc state bit 6/7, facing yaw/pitch, target distance)
//! - `source/game/player_control.cpp` (action.look.yaw `[0, 2*pi)` wrap)
//! - `source/interface/chud/chud_draw.cpp` (`chud_apply_widget_animation_definition_template`, `chud_draw_round`)
//! - `source/interface/chud/chud_definitions.cpp` (`chud_animation_interpolate_reals`)

pub const UNIT_MISC_BINOCULARS_ENABLED: u32 = 1 << 6;
pub const UNIT_MISC_BINOCULARS_DISABLED: u32 = 1 << 7;
pub const WORLD_UNITS_TO_METERS: f32 = 3.048;

extern "C" {
    fn h3_binoculars_unit_misc_state(
        zoom_level: i32,
        weapon_is_zoomable: bool,
        first_person: bool,
    ) -> u32;
    fn h3_binoculars_facing_yaw(yaw: f32) -> f32;
    fn h3_binoculars_facing_pitch(pitch: f32) -> f32;
    fn h3_binoculars_target_distance(distance_wu: f32) -> f32;
    fn h3_binoculars_eval_animation_vec4(
        fraction: f32,
        period_ms: f32,
        curve: *const f32,
        curve_len: i32,
        t0: i32,
        v0: *const f32,
        t1: i32,
        v1: *const f32,
        out: *mut f32,
    );
    fn h3_binoculars_round(value: f32) -> i32;
}

pub fn unit_misc_state(zoom_level: i32, weapon_is_zoomable: bool, first_person: bool) -> u32 {
    unsafe { h3_binoculars_unit_misc_state(zoom_level, weapon_is_zoomable, first_person) }
}

pub fn is_active(zoom_level: i32, weapon_is_zoomable: bool, first_person: bool) -> bool {
    (unit_misc_state(zoom_level, weapon_is_zoomable, first_person) & UNIT_MISC_BINOCULARS_ENABLED) != 0
}

pub fn facing_yaw_input(yaw: f32) -> f32 {
    unsafe { h3_binoculars_facing_yaw(yaw) }
}

pub fn facing_pitch_input(pitch: f32) -> f32 {
    unsafe { h3_binoculars_facing_pitch(pitch) }
}

pub fn target_distance_meters(distance_wu: f32) -> f32 {
    unsafe { h3_binoculars_target_distance(distance_wu) }
}

pub fn eval_animation_vec4(
    fraction: f32,
    period_ms: f32,
    curve: &[f32],
    t0: i32,
    v0: [f32; 4],
    t1: i32,
    v1: [f32; 4],
) -> [f32; 4] {
    let mut out = [0.0f32; 4];
    unsafe {
        h3_binoculars_eval_animation_vec4(
            fraction,
            period_ms,
            curve.as_ptr(),
            curve.len() as i32,
            t0,
            v0.as_ptr(),
            t1,
            v1.as_ptr(),
            out.as_mut_ptr(),
        );
    }
    out
}

pub fn chud_round(value: f32) -> i32 {
    unsafe { h3_binoculars_round(value) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binoculars_state_bit6_and_bit7() {
        assert_eq!(unit_misc_state(-1, false, true), UNIT_MISC_BINOCULARS_DISABLED);
        assert!(!is_active(-1, false, true));

        assert_eq!(unit_misc_state(0, false, true), UNIT_MISC_BINOCULARS_ENABLED);
        assert!(is_active(0, false, true));

        assert_eq!(unit_misc_state(0, true, true), UNIT_MISC_BINOCULARS_DISABLED);
        assert!(!is_active(0, true, true));

        assert_eq!(unit_misc_state(0, false, false), UNIT_MISC_BINOCULARS_DISABLED);
        assert!(!is_active(0, false, false));
    }

    #[test]
    fn facing_yaw_pitch_and_distance() {
        let eps = 1e-5;
        assert!((facing_yaw_input(0.0) - 0.0).abs() < eps);
        assert!((facing_yaw_input(std::f32::consts::FRAC_PI_2) - 0.25).abs() < eps);
        assert!((facing_yaw_input(-std::f32::consts::FRAC_PI_2) - 0.75).abs() < eps);
        assert!((facing_yaw_input(std::f32::consts::PI) - 0.5).abs() < eps);

        assert!((facing_pitch_input(0.0) - 0.5).abs() < eps);
        assert!((facing_pitch_input(std::f32::consts::FRAC_PI_2) - 1.0).abs() < eps);
        assert!((facing_pitch_input(-std::f32::consts::FRAC_PI_2) - 0.0).abs() < eps);

        assert!((target_distance_meters(10.0) - 30.48).abs() < 1e-4);
        assert!((target_distance_meters(0.0) - 0.0).abs() < eps);
        assert!(target_distance_meters(-1.0) < 0.0);
    }

    #[test]
    fn yaw_and_pitch_slide_curves_invert_offset() {
        let eps = 1e-5;
        let curve = [-1.0f32, 1.0f32];
        let yaw0 = eval_animation_vec4(0.25, 1000.0, &curve, 0, [0.39, 0.9, 0.0, 0.0], 1000, [0.39, 0.9, 1.0, 0.0]);
        assert!((yaw0[0] - 0.39).abs() < eps);
        assert!((yaw0[1] - 0.9).abs() < eps);
        assert!((yaw0[2] - 0.75).abs() < eps);
        assert!((yaw0[3] - 0.0).abs() < eps);

        let pitch = eval_animation_vec4(0.8, 1000.0, &curve, 0, [1.0, 0.35, 0.0, 0.0], 1000, [1.0, 0.35, 0.0, 1.0]);
        assert!((pitch[0] - 1.0).abs() < eps);
        assert!((pitch[1] - 0.35).abs() < eps);
        assert!((pitch[2] - 0.0).abs() < eps);
        assert!((pitch[3] - 0.2).abs() < eps);
    }

    #[test]
    fn chud_draw_round_matches_source() {
        assert_eq!(chud_round(2.5), 3);
        assert_eq!(chud_round(2.49), 2);
        assert_eq!(chud_round(-2.5), -3);
        assert_eq!(chud_round(0.0), 0);
    }
}
