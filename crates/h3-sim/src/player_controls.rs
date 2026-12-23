//! Browser host for the imported input_abstraction and player_control routines.
//! The camera result is never an input to the controller. During entry and
//! dismount its director can be looking in a different direction for many frames.
use crate::{
    game::Simulation,
    math::{dir_to_yaw_pitch, yaw_pitch_to_dir},
    player_look::{self, Constants, ConstantsDef, FrameInput, SeatParams, Settings, State, StepResult, WeaponParams},
    sandbox::CompiledSandbox,
    vehicles::axes,
};
use serde::Deserialize;
use std::collections::BTreeMap;

extern "C" {
    fn h3_player_scale_sticks(input: &mut FrameInput);
    fn h3_player_zoom_step(out:&mut crate::weapons::ZoomState, constants:&Constants,
        def:&WeaponParams, actions:u32, seat_flags:i32, perspective:i32, frames:i32,
        reloading:i32, firing:i32, x:f32, y:f32, deadzone:f32);
}

#[derive(Debug, Deserialize)]
pub struct Profile {
    constants: ConstantsDef,
    biped_camera: SeatParams,
    weapons: BTreeMap<String, WeaponParams>,
}

pub(crate) struct Controls {
    constants: Constants,
    biped: SeatParams,
    weapons: Vec<WeaponParams>,
    state: State,
    pub settings: Settings,
    result: StepResult,
    pub(crate) look_axes: [f32;2],
    pad: [u32;27],
    key_actions: [u32;27],
    pub layout: u32,
}

impl Controls {
    pub fn new(profile: &Profile, sandbox: &CompiledSandbox) -> Result<Self,String> {
        let weapons = sandbox.weapons.iter().map(|w| {
            profile.weapons.get(&w.id).copied().ok_or_else(||format!("missing player look data for {}",w.id))
        }).collect::<Result<_,_>>()?;
        Ok(Self {
            constants: Constants::from(&profile.constants),
            biped: profile.biped_camera,
            weapons,
            state: State::default(),
            settings: Settings::pc_defaults(),
            result: StepResult::default(),
            look_axes: [0.;2],
            pad: [0;27],
            key_actions: [0;27],
            layout: 0,
        })
    }

    /// The orbit camera consumes relative angles. Keep the stick acceleration
    /// and mouse movement history across successive display samples.
    pub fn consume_orbit_delta(&mut self) {
        self.state.yaw = 0.;
        self.state.pitch = 0.;
    }

    pub fn reset_pad(&mut self) { self.pad.fill(0); self.key_actions.fill(0); }

    pub fn reset(&mut self, yaw:f32, pitch:f32) {
        self.state.reset(yaw, pitch);
        self.look_axes=[0.;2];
    }
}

impl Simulation {
    pub(crate) fn update_zoom(&mut self, ui:usize, input:crate::physics::PlayerInput, switched:bool, melee:bool) {
        use crate::physics::{BTN_ZOOM,BTN_FIRE_PRIMARY,BTN_FIRE_LEFT};
        let seat=self.seat_of(ui).map_or(-1,|(vi,si)|{
            let d=&self.vehicle_defs[self.vehicles[vi].class];
            d.seats[si].flags as i32
        });
        let unit=&mut self.units[ui];
        let c=&self.controls;
        let w=unit.primary.weapon_idx;
        let [x,y] = if let Some(net) = &self.online {
            net.look.get(ui).copied().unwrap_or_default()
        } else if ui == self.local { c.look_axes } else { [0.;2] };
        // ZoomInput action slots correspond to the action_executing queries in
        // units.cpp. Active throw, swap, entry and death also clear zoom at source.
        let actions=(u32::from(melee)<<1) |
            (u32::from(unit.throwing())<<2) | (u32::from(switched)<<4);
        let frames=i32::from(input.held(BTN_ZOOM)) + i32::from(input.held(BTN_ZOOM) && !input.pressed(BTN_ZOOM));
        let firing=i32::from(input.held(BTN_FIRE_PRIMARY)) | (i32::from(input.held(BTN_FIRE_LEFT))<<1);
        let reload=unit.primary.reload_ticks>0 || unit.dual.as_ref().is_some_and(|w|w.reload_ticks>0);
        // Match director_game_desired_perspective for a biped using a support item.
        let (perspective,_) = crate::seat_camera::desired_perspective(seat!=-1,seat as u32,
            unit.transit.map_or(0, |t|t.action),self.sandbox.weapons[w].third_person);
        unsafe { h3_player_zoom_step(&mut unit.zoom,&c.constants,&c.weapons[w],actions,seat,
            perspective,frames,i32::from(reload),firing,x,y,self.sandbox.zoom_look_threshold); }
    }

    /// The raw input sample is consumed once per display pass. The absolute
    /// sim_set_player_input ABI still accepts the resolved angles for replays.
    pub fn step_player_look(&mut self, mut io:FrameInput, free_camera:bool) -> &StepResult {
        let mut seat = self.controls.biped;
        let mut wp = WeaponParams::unarmed();
        if let Some(u) = self.online.as_ref().and_then(|n|n.prediction.as_ref()?.unit.as_ref()).or_else(||self.units.get(self.local)).filter(|u|u.alive && !free_camera) {
            if let Some((vi,si)) = self.seat_of(self.local) {
                let v=&self.vehicles[vi];
                let d=&self.vehicle_defs[v.class];
                let board=u.transit.and_then(|t|t.board);
                if let Some(m)=d.seating.get(si,board) {
                    seat=m.look;
                    let [f,_,up]=axes(v.rot);
                    io.parent_forward=f;
                    io.parent_up=up;
                    io.root_forward=f;
                    io.parent_velocity=v.velocity;
                }
            }
            wp=self.controls.weapons[u.primary.weapon_idx];
            wp.has_weapon[0]=1;
            wp.firing_error_fraction[0]=u.primary.error_frac;
            if let Some(dual)=&u.dual {
                let second=&self.controls.weapons[dual.weapon_idx];
                wp.pitch_min[1]=second.pitch_min[0];
                wp.pitch_max[1]=second.pitch_max[0];
                wp.pitch_exponent[1]=second.pitch_exponent[0];
                wp.firing_error_fraction[1]=dual.error_frac;
                wp.has_weapon[1]=1;
            }
            io.zoom_level=i16::from(u.zoom.level);
            if io.gamepad_connected != 0 {
                let tracking = self.compute_stick_tracking(
                    self.controls.state.yaw,
                    self.controls.state.pitch,
                    io.zoom_level,
                );
                io.aim_assist_yaw = tracking.yaw;
                io.aim_assist_pitch = tracking.pitch;
                io.aim_assist_scale = tracking.scale;
            }
        }
        if io.gamepad_connected != 0 {
            unsafe { h3_player_scale_sticks(&mut io) };
        }
        let controls=&mut self.controls;
        controls.result=controls.state.sample(&controls.constants,&controls.settings,&seat,&wp,&io,&mut controls.look_axes);
        controls.result.yaw=controls.state.yaw_signed();
        &controls.result
    }

    // high_hz_interpolation.cpp::vehicle_pitch_range_turn rides the pitch
    // boundary in the moving vehicle frame. Don't clamp to a world-space pitch.
    pub(crate) fn display_player_look(&self,alpha:f32,yaw:f32,pitch:f32)->(f32,f32) {
        let Some((vi,si))=self.seat_of(self.local) else {return (yaw,pitch)};
        let v=&self.vehicles[vi];
        let d=&self.vehicle_defs[v.class];
        let board=self.units[self.local].transit.and_then(|t|t.board);
        let Some(m)=d.seating.get(si,board) else {return (yaw,pitch)};
        if m.look.camera_flags&1!=0 || m.look.pitch_range==[0.,0.] {return (yaw,pitch)}
        let [f0,_,u0]=axes(v.previous_rot);
        let [f1,_,u1]=axes(v.rot);
        let (dir,changed)=player_look::vehicle_pitch_display(yaw_pitch_to_dir(yaw,pitch),
            f0,u0,f1,u1,alpha,m.look.pitch_range);
        if changed {dir_to_yaw_pitch(dir)} else {(yaw,pitch)}
    }
}

// C++ Pad is 76 bytes, 4-byte aligned, pointer-free and owned per sim.
impl Simulation {
    // The hold exception for an overturned vehicle uses the very same
    // player_find_action_context result as the prompt and actual action.
    fn targeting_flip(&self) -> bool {
        !self.vehicles.is_empty() && self.units.get(self.local).is_some_and(|u|u.alive && u.ride.is_none()) &&
            self.pickup_action_context(self.local).flip_vehicle().is_some()
    }
    pub(crate) fn sample_keys(&mut self, right_ms:i32, left_ms:i32, context:u32) -> u32 {
        extern "C" {
            fn h3_key_interactions(state:*mut [u32;27],right:i32,left:i32,hold:f32,context:u32)->u32;
        }
        let mut flags=context & 3;
        if right_ms>=0 && self.targeting_flip() { flags|=128; }
        unsafe { h3_key_interactions(&mut self.controls.key_actions,right_ms,left_ms,
            self.sandbox.minimum_hold_time, flags) }
    }

    pub(crate) fn sample_pad(&mut self, mask:u32, lt:u8, rt:u8, elapsed:u32, context:u32)->u32 {
        extern "C" {
            fn h3_pad_action_mask(preset:u32) -> u32;
            fn h3_pad_sample(state:*mut [u32;27],preset:u32,buttons:u32,lt:u8,rt:u8,
                ms:u32,hold:f32,ctx:u32,forward:f32,strafe:f32)->u32;
        }
        let mut flags=context&3;
        if let Some(u)=self.units.get(self.local) {
            flags|=u32::from(!u.body.grounded)<<2;
            flags|=((self.sandbox.weapons[u.primary.weapon_idx].flags>>18)&1)<<3;
            if let Some((vi,si))=self.seat_of(self.local) {
                flags|=self.vehicle_defs[self.vehicles[vi].class].seats[si].flags&32;
                flags|=u32::from(u.transit.and_then(|t|t.board).is_some())<<6;
            } else if mask!=0 && mask & unsafe {h3_pad_action_mask(self.controls.layout)} != 0 && self.targeting_flip() { flags|=128; }
        }
        let controls=&mut self.controls;
        unsafe {h3_pad_sample(&mut controls.pad,controls.layout,mask,lt,rt,elapsed,
            self.sandbox.minimum_hold_time,flags,controls.result.throttle_x,controls.result.throttle_y)}
    }
}
