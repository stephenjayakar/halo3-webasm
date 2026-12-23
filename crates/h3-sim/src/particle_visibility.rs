//! source/effects/particle_system.cpp selects the particle pass per viewer.
//! Pass four means the system is hidden, including first-person effects
//! that have no 'show when zoomed' bit.
pub fn visible(flags: u32, camera_mode: u16, viewer_firing: bool, zoom: i16) -> bool {
    extern "C" {
        fn h3_particle_pass(flags: u32, camera: u16, owner: i32, zoom: i16) -> i32;
    }
    unsafe { h3_particle_pass(flags, camera_mode, i32::from(viewer_firing), zoom) != 4 }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zoom_and_player_mask_are_presentation_state() {
        for zoom in [-1, 0, 1, 2] {
            assert_eq!(visible(0,1,true,zoom), zoom < 0);
            assert!(visible(1<<8,1,true,zoom));
            assert!(!visible(0,1,false,zoom));
            assert!(!visible(1<<8,2,true,zoom));
            assert!(visible(0,2,false,zoom));
            assert!(visible(0,0,false,zoom));
        }
    }
}
