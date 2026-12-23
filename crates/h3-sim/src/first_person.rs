//! Source-controlled first-person motion. The tick controller is shared by
//! native and WebAssembly builds. WebGL only samples the resulting channels.
use crate::clock::DT;
use crate::game::Unit;
use crate::physics::normalize_move_axes;
use crate::sandbox::WeaponDef;

#[repr(C)]
#[derive(Debug, Default, Clone, Copy)]
struct Controller {
    movement: [f32; 8],
    facing: [f32; 4],
    flags: u32,
    time: f32,
    duration: f32,
    interpolation_type: u16,
    interpolation_flags: u16,
    elapsed: f32,
    hands: [[f32; 2]; 2],
}
const _: () = assert!(std::mem::size_of::<Controller>() == 84);

extern "C" {
    fn h3_fp_control(state: *mut Controller, tuning: *const f32, forward:f32, left:f32,
        yaw:f32, pitch:f32, airborne:bool, fired:u32, out:*mut f32);
}

#[derive(Default, Clone, Debug)]
pub(crate) struct Motion {
    state:Controller,
    last:[f32;9],
    now:[f32;9],
    fire_seq:[u32;2],
    active:Option<(u32,usize)>,
}

impl Motion {
    pub fn update(&mut self, unit:&Unit, weapon:&WeaponDef) {
        if !unit.alive || unit.ride.is_some() || weapon.third_person {
            self.active=None;
            return;
        }
        let key=(unit.spawn_seq,unit.primary.weapon_idx);
        let reset=self.active!=Some(key);
        let seq=[unit.fire_seq,unit.dual_fire_seq];
        if reset {
            self.state=Controller::default();
            self.fire_seq=seq;
            self.active=Some(key);
        }
        self.last=self.now;
        let fired=u32::from(self.fire_seq[0]!=seq[0]) | (u32::from(self.fire_seq[1]!=seq[1])<<1);
        self.fire_seq=seq;
        // unit.throttle.j is positive left. Browser input is positive right.
        let (forward,right)=normalize_move_axes(unit.input.move_fwd,unit.input.move_right);
        unsafe {
            h3_fp_control(&mut self.state,weapon.fp_motion.as_ptr(),forward,-right,unit.body.yaw,
                unit.body.pitch,!unit.body.grounded,fired,self.now.as_mut_ptr());
        }
        if reset {self.last=self.now;}
        // The first frame of a freshly attached movement animation is zero.
        // Never interpolate backward through a previous walk cycle.
        if self.last[5] > self.now[5] {self.last[5]=self.now[5];}
    }

    pub fn sample(&self,tick:u32,alpha:f32)->[f32;10] {
        let mut result=[0.;10];
        if self.active.is_some() {
            for (i,v) in result[..9].iter_mut().enumerate() {
                *v=self.last[i]+(self.now[i]-self.last[i])*alpha;
            }
        }
        result[9]=(tick as f32 + alpha)*DT;
        result
    }
}

// Auxiliary clips are resolved against the actual graph by extract_sandbox.
// Query the four duration modes once, then cache them by animation name.
#[derive(Clone,Copy,Debug,Default)]
pub struct Timing {
    pub total:u16,
    pub interrupt:u16,
    pub primary:Option<u16>,
    pub secondary:Option<u16>,
    pub transfer:u16,
}

impl Timing {
    pub fn decode(raw:[i16;4])->Self {
        extern "C" { fn h3_fp_ticks(animation:*const i16,mode:i16)->i16; }
        let ticks=|mode|unsafe{h3_fp_ticks(raw.as_ptr(),mode)};
        Self{
            total:ticks(0).max(0) as u16,
            interrupt:ticks(1).max(0) as u16,
            primary:u16::try_from(ticks(2)).ok(),
            secondary:u16::try_from(raw[2]).ok(),
            transfer:ticks(3).max(0) as u16,
        }
    }
}
