//! The object table and animation channel bridge for units.cpp, actions.cpp and
//! biped_vehicle_motor_program.cpp. Boarders occupy their own marker. They
//! must never alias the target's driver controls or clear its slot on death.
use crate::{
    game::{weapon_stance_class, Simulation, Unit, BTN_PICKUP},
    math::Vec3,
    physics::{BTN_GRENADE, BTN_MELEE},
    vehicle_entry::{self, Choice},
    vehicles::{rotate, Definition, Ride, Vehicle, INSTANCE},
    weapons::ZoomState,
};
use serde::Deserialize;

// Authored graph state string IDs, also exported by extract_boarding.py.
const ENTER: i32 = 84;
const ENTER_A: i32 = 660;
const EXIT: i32 = 85;
const DETACH: i32 = 1190;
const BOARD: i32 = 184;
const EJECT: i32 = 185;
const IDLE: i32 = 12;
const MELEE: i32 = 10;
const PLANT: i32 = 34;
const EVICT: u32 = 1;
const IMMEDIATE: u32 = 2;
const TRANSFER: u32 = 4;
const RELEASE: u32 = 8;
const FACE: u32 = 16;
const INTERRUPT: u32 = 32;
const KEYFRAME: u32 = 128;
const END: u32 = 256;

/// Authored frame, reference flags, asset kind, and decoded outputs.
/// The clip can contain a sound and an effect at the same timestamp.
#[derive(Clone,Debug,Deserialize)]
pub struct ClipEvent(i16,u16,bool,Vec<String>,Vec<String>);

#[derive(Clone,Copy,Default)]
#[repr(C)]
struct Event {
    frame:i16, flags:u16, effect:i32,
}

extern "C" {
    fn h3_animation_asset_events(events:*const Event,n:u32,start:f32,end:f32,flags:u16)->u32;
    fn h3_seat_channel(frame:i32,count:i32,key:i32,action:i32,flags:u32,linked_flags:u32,
        rider:i32,kind:i32) -> u32;
}

#[derive(Clone,Debug,Deserialize)]
pub struct Seats {
    pub ride: Vec<Option<MotorSeat>>,
    pub board: Vec<Option<MotorSeat>>,
}
#[derive(Clone,Debug,Deserialize)]
pub struct MotorSeat {
    pub look: crate::player_look::SeatParams,
    pub anchor: Vec3,
    #[serde(flatten)]
    pub camera_track: crate::seat_camera::Track,
    pub label:String,
    pub flags:u32,
    pub pos:Vec3,
    pub axes:[Vec3;3],
    pub actions:Vec<(i32,i32,usize)>,
    pub target:Option<usize>,
    pub prompt:String,
    pub grenade:Option<Vec3>,
}
#[derive(Clone,Debug,Deserialize)]
pub struct ClipLibrary {
    pub paths:Vec<Path>,
    pub pelvis_z:f32,
    pub transition:[f32;2],
}
#[derive(Clone,Debug,Deserialize)]
pub struct Path {
    pub name:String,
    pub events:Vec<ClipEvent>,
    pub playback: u16,
    pub key:i32,
    pub roots:Vec<[i16;3]>,
    pub forward:Vec3,
}
#[derive(Clone,Copy,Debug)]
pub struct Task {
    pub board:Option<usize>,
    pub action:i32,
    pub path:usize,
    pub start:u32,
    pub from:Vec3,
    pub yaw:f32,
    pub fired:bool,
}
impl Task {
    pub fn exiting(self)->bool {matches!(self.action,EXIT|EJECT|DETACH)}
    pub fn entering(self)->bool {matches!(self.action,ENTER|660..=663)}
    pub fn elapsed(self,tick:u32)->u32 {tick.saturating_sub(self.start)}
    pub fn frame(self,tick:u32,alpha:f32)->f32 {
        // H3RF interpolates the previous tick to the current tick.
        (self.elapsed(tick) as f32 - 1.0 + alpha).max(0.)
    }
}
impl Seats {
    pub fn get(&self, index:usize,board:Option<usize>)->Option<&MotorSeat>{
        match board {
            Some(i)=>self.board.get(i)?.as_ref().filter(|s|s.target==Some(index)),
            None=>self.ride.get(index)?.as_ref()
        }
    }
}
impl MotorSeat {
    fn path(&self,action:i32,stance:i32)->Option<usize>{
        let lookup=|class| self.actions.iter().find(|a|a.0==action && a.1==class).map(|a|a.2);
        lookup(stance).or_else(||lookup(-1))
    }
    fn transform(&self,p:Vec3)->Vec3 {self.axes[0]*p.x+self.axes[1]*p.y+self.axes[2]*p.z}
}
impl ClipLibrary {
    // motor_animation_fix_pill projects the bind pelvis offset down the world
    // vertical. Applying the offset in chassis space breaks on banked vehicles.
    fn position(&self, v:&Vehicle,seat:&MotorSeat,task:Task,tick:u32)->Vec3 {
        let roots=&self.paths[task.path].roots;
        let i=task.elapsed(tick) as usize;
        let [x,y,z]=roots[if task.action==IDLE {i%roots.len()} else {i.min(roots.len()-1)}];
        let p=Vec3::new(x as f32,y as f32,z as f32)*0.0001;
        v.world(seat.pos+seat.transform(p))-Vec3::UP*self.pelvis_z
    }
    pub(crate) fn rider_position(&self,u:&Unit,v:&Vehicle,d:&Definition,tick:u32)->Vec3 {
        let r=u.ride.expect("attached rider");
        if let Some(t)=u.transit {
            if let Some(s)=d.seating.get(r.seat,t.board){
                return self.position(v,s,t,tick)
            }
        }
        v.world(d.seats[r.seat].pos)
    }
}
impl Simulation {
    pub(crate) fn render_transits(&self,alpha:f32)->Vec<[f32;10]> {
        self.units.iter().enumerate().filter_map(|(ui,u)|{
            let t=u.transit?;
            u.ride?;
            Some([ui as f32,t.board.map_or(-1.,|i|i as f32),t.action as f32,
                t.frame(self.sim_tick,alpha),t.from.x,t.from.y,t.from.z,t.yaw,
                t.entering() as u8 as f32,t.start as f32])
        }).collect()
    }

    // players.cpp::player_find_action_context iterates objects, then
    // player_consider_vehicle_seat considers the hull and its mounted seats.
    pub fn entry_action(&self,ui:usize)->Option<(usize,Choice)> {
        let u=self.units.get(ui)?;
        if !u.alive || u.ride.is_some() {return None}
    let usage = u.vit.resolved.map_or(3, |r| r.vehicle_usage);
        // source/units/units.cpp:6488-6496: 1 = no vehicles, 2 = passenger only.
        if usage == 1 {return None}
        let eye=u.body.eye_pos(&self.sandbox.biped);
        let mut best:Option<(usize,Choice)>=None;
        for (vi,v) in self.vehicles.iter().enumerate() {
            if !v.active(){continue}
            let d=&self.vehicle_defs[v.class];
            if (eye-v.pos).len_sq()>d.entry.reach_sq {continue}
            let Some(c)=vehicle_entry::consider(self,ui,vi,best.map(|(_,c)|c)) else {continue};
            if usage == 2 && (d.seats[c.seat].driver || d.seats[c.seat].gunner) {continue}
            if d.seating.get(c.seat,c.boarding).is_none(){continue}
            if let Some(b)=&self.brains[ui] {
                if !b.pilot.wants(Ride{handle:v.handle,seat:c.seat}) || c.boarding.is_some() {continue}
                if v.occupants.iter().flatten().any(|&i|!self.units_are_allies(ui, i)){continue}
            }
            best=Some((vi,c));
        }
        best
    }
    fn seat_task(&self,ui:usize,vi:usize,si:usize,board:Option<usize>,action:i32)->Option<Task>{
        let u=&self.units[ui];
        let seat=self.vehicle_defs[self.vehicles[vi].class].seating.get(si,board)?;
        let stance=weapon_stance_class(&self.sandbox.weapons[u.primary.weapon_idx].id,u.dual.is_some()) as i32;
        let path=seat.path(action,stance).filter(|&i|self.seat_clips.paths.get(i).is_some_and(|p|!p.roots.is_empty()))?;
        Some(Task{board,action,path,start:self.sim_tick,from:u.body.pos,yaw:u.body.yaw,
            fired:false})
    }
    pub(crate) fn face_driver(&mut self,ui:usize,vi:usize,seat:usize){
        let v=&self.vehicles[vi];
        let d=&self.vehicle_defs[v.class];
        let flags=d.seats[seat].flags;
        let parent=v.occupants[seat].filter(|&i|i!=ui)
            .map(|i|self.units[i].body.forward_dir())
            .unwrap_or_else(||crate::vehicles::axes(v.rot)[0]);
        let u=&mut self.units[ui];
        let [yaw,pitch]=vehicle_entry::facing(parent, flags, [u.body.yaw,u.body.pitch]);
        u.input.yaw=yaw;
        u.input.pitch=pitch;
        u.body.yaw=yaw;
        u.body.pitch=pitch;
        u.body.prev_yaw=yaw;
        u.body.prev_pitch=pitch;
        if ui == self.local {
            self.human_input.yaw=yaw;
            self.human_input.pitch=pitch;
        }
    }
    pub(crate) fn begin_entry(&mut self,ui:usize,vi:usize,c:Choice)->bool{
        let action=if c.entrance>0 {ENTER_A+c.entrance-1} else {ENTER};
        let Some(t)=self.seat_task(ui,vi,c.seat,c.boarding,action) else {return false};
        self.interrupt_inventory(ui);
        if c.boarding.is_some(){
            let u=&mut self.units[ui];
            u.ride=Some(Ride{handle:self.vehicles[vi].handle,seat:c.seat});
            u.zoom=ZoomState::unzoomed();
            u.primary.clear_target();
            u.body.grounded=false;
        } else {
            self.mount_seat(ui,vi,c.seat);
            if self.units[ui].ride.is_none(){return false}
        }
        self.suppress_interaction(ui);
        self.units[ui].transit=Some(t);
        self.seat_animation_events(ui,vi,t);
        self.units[ui].body.prev_pos=t.from;
        self.vehicles[vi].last_use=Some(self.sim_tick);
        true
    }
    // mixing_board/channels/animation_channel.cpp::update_to_frame_position.
    // This motor advances one 30 Hz sample per tick. Dispatch the source
    // interval once per step even on a frame that advances several ticks.
    fn seat_animation_events(&mut self,ui:usize,vi:usize,t:Task){
        let clip=&self.seat_clips.paths[t.path];
        if clip.events.is_empty(){return}
        let mut table=[Event::default();32];
        assert!(clip.events.len()<=table.len());
        for (row,event) in table.iter_mut().zip(&clip.events){
            *row=Event { frame:event.0,flags:event.1,effect:event.2.into() };
        }
        let start=t.elapsed(self.sim_tick) as f32;
        let mask=unsafe {h3_animation_asset_events(table.as_ptr(),clip.events.len() as u32,start,start+1.,clip.playback)};
        if mask==0 {return}
        let v=&self.vehicles[vi];
        let position=self.seat_clips.rider_position(&self.units[ui],v,&self.vehicle_defs[v.class],self.sim_tick);
        for (index,ClipEvent(_,_,_,sounds,impacts)) in clip.events.iter().enumerate(){
            if mask & (1u32<<index)==0 {continue}
            for key in impacts {
                if let Some(&k)=self.sandbox.dmg_path_to_idx.get(key) {
                    self.beam_contacts.push((INSTANCE|v.handle,ui,k,1.));
                }
            }
            for key in sounds {
                self.audio_events.push(crate::game::AudioEvent{
                    key:key.clone(), source_id:Some(ui as u32*2),gain:1.,
                    pos:(ui != self.local).then_some([position.x,position.y,position.z]),
                });
            }
        }
    }
    fn set_task(&mut self,ui:usize,action:i32)->bool{
        let Some((vi,si))=self.seat_of(ui) else {return false};
        let board=self.units[ui].transit.and_then(|t|t.board);
        let Some(t)=self.seat_task(ui,vi,si,board,action) else {return false};
        self.units[ui].transit=Some(t);
        self.seat_animation_events(ui,vi,t);
        true
    }
    pub(crate) fn has_linked_boarder(&self,vi:usize,si:usize)->bool{
        let handle=self.vehicles[vi].handle;
        self.units.iter().any(|u|{
            u.alive && u.ride.is_some_and(|r|r.handle==handle && r.seat==si)
                && u.transit.is_some_and(|t|t.board.is_some())
        })
    }
    pub(crate) fn submit_seat_exit(&mut self,ui:usize,vi:usize,si:usize,active_state:i32,frame:f32,
                                   pressed_pickup:bool,pressed_melee:bool)->bool{
        let v=&self.vehicles[vi];
        let d=&self.vehicle_defs[v.class];
        let board=self.units[ui].transit.and_then(|t|t.board);
        let Some(seat)=d.seating.get(si,board) else {return false};
        let mut action_flags=0u32;
        let mut button_flags=0u16;
        if pressed_melee { action_flags|=crate::seat_detach::PLAYER_ACTION_FLAG_USE_MELEE; }
        if pressed_pickup { button_flags|=crate::seat_detach::PLAYER_BUTTON_FLAG_ACTION_PRESSED; }
        if action_flags==0 && button_flags==0 {return false}
        let want_state=if pressed_pickup {EXIT} else {DETACH};
        let stance=weapon_stance_class(&self.sandbox.weapons[self.units[ui].primary.weapon_idx].id,
            self.units[ui].dual.is_some()) as i32;
        let has_clip=seat.path(want_state,stance)
            .is_some_and(|i|self.seat_clips.paths.get(i).is_some_and(|p|!p.roots.is_empty()));
        let out=crate::seat_detach::evaluate_submit(&crate::seat_detach::SubmitInput{
            action_flags_u32:action_flags,
            button_flags_u16:button_flags,
            _pad0:0,
            seat_flags:seat.flags,
            vehicle_unit_flags:d.unit_flags,
            has_parent_seat:1,
            active_task_action:crate::seat_detach::active_action_from_state(active_state),
            current_state_id:active_state,
            channel_frame_position:frame,
            has_exit_clip:i32::from(has_clip),
            has_boarding_occupant:i32::from(board.is_none() && self.has_linked_boarder(vi,si)),
            is_predicted:0,
            force:0,
        });
        if out.submitted==0 {return false}
        if !self.set_task(ui,out.animation_state) {
            if out.animation_state==EXIT {self.leave_seat(ui)} else {return false}
        }
        true
    }
    pub(crate) fn request_exit(&mut self,ui:usize){
        if !self.set_task(ui,EXIT) {self.leave_seat(ui)}
    }
    fn finish_exit_task(&mut self,ui:usize,vi:usize,si:usize,t:Task,frame:u32){
        let d=&self.vehicle_defs[self.vehicles[vi].class];
        let clip_len=self.seat_clips.paths[t.path].roots.len() as i32;
        let is_detach=t.action==DETACH;
        let seat_flags=d.seating.get(si,t.board).map_or(0,|s|s.flags);
        let exit_to_default=u8::from(is_detach || (seat_flags & (1u32<<crate::seat_detach::SEAT_FLAG_EXIT_TO_GROUND_BIT))!=0);
        let detach_spec=d.detach.clone();
        let detached_weapon_def=detach_spec.as_ref()
            .and_then(|s|self.sandbox.weapon_idx(&s.weapon))
            .map_or(-1,|idx|idx as i32);
        let detachment_damage_def=detach_spec.as_ref()
            .filter(|s|s.damage>0.)
            .map_or(-1,|_|1);
        let u=&self.units[ui];
        let mut inv=[-1i32;4];
        let mut ages=[0i32;4];
        let mut sup=[0u8;4];
        inv[0]=0;
        ages[0]=2;
        sup[0]=u8::from(self.sandbox.weapons[u.primary.weapon_idx].support);
        if let Some(sec)=&u.secondary {
            inv[1]=1;
            ages[1]=1;
            sup[1]=u8::from(self.sandbox.weapons[sec.weapon_idx].support);
        }
        let step_out=crate::seat_detach::evaluate_step(&crate::seat_detach::StepInput{
            frame:frame as i32,
            frame_count:clip_len,
            exit_to_default,
            detach:u8::from(is_detach),
            _pad0:[0;2],
            detached_weapon_def,
            detachment_damage_def,
            inventory_weapons:inv,
            inventory_ages:ages,
            inventory_support:sup,
            current_weapon_slot:0,
            desired_weapon_slot:-1,
        });
        self.finish_dismount(ui);
        if step_out.detached_weapon_spawned!=0 && step_out.detached_weapon_def>=0 {
            let widx=step_out.detached_weapon_def as usize;
            let new_inst=crate::weapons::WeaponInstance::new(&self.sandbox.weapons[widx]);
            if self.units[ui].dual.is_some() {
                self.drop_dual_weapon(ui);
            }
            let unit=&mut self.units[ui];
            let old=std::mem::replace(&mut unit.primary,new_inst);
            if self.sandbox.weapons[widx].support && unit.stowed.is_none() {
                unit.stowed=Some(old);
            } else {
                self.toss_weapon(ui,old,false);
            }
            let unit=&mut self.units[ui];
            unit.zoom=ZoomState::unzoomed();
            if step_out.immediate_equip!=0 {
                unit.trigger_action(1,0);
            }
        }
        if step_out.detachment_damage_applied!=0 {
            if let Some(spec)=detach_spec {
                let v=&mut self.vehicles[vi];
                let d=&self.vehicle_defs[v.class];
                v.health=(v.health-spec.damage).max(0.);
                v.last_hit=self.sim_tick;
                if v.health<=0. {
                    let p=v.center(d);
                    v.inactive=if v.respawn==0 {u32::MAX} else {self.sim_tick.saturating_add(v.respawn)};
                    crate::surface_hits::burst(&self.sandbox, &d.visual, p, Vec3::UP,
                        v.handle, self.sim_tick, &mut self.surface_hits);
                    if let Some(f)=d.flash {
                        self.vfx.push(crate::weapons::TransientVfx{
                            kind:crate::weapons::VfxKind::Explosion,pos:p,end_pos:p,
                            color:f.color,radius:f.radius,ttl:f.lifetime,max_ttl:f.lifetime,
                        });
                    }
                }
            }
        }
    }

    // motor_animation.cpp::motor_animation_exit_seat_reset_velocity and
    // motor_animation_fix_pill. Keep the safe exit search for blocked poses.
    fn finish_dismount(&mut self,ui:usize){
        let at=self.seat_of(ui).and_then(|(vi,si)|{
            let v=&self.vehicles[vi];
            let d=&self.vehicle_defs[v.class];
            let t=self.units[ui].transit?;
            let s=d.seating.get(si,t.board)?;
            let p=self.seat_clips.position(v,s,t,self.sim_tick);
            let forward=rotate(v.rot,s.transform(self.seat_clips.paths[t.path].forward));
            let cfg=&self.sandbox.biped;
            let center=v.center(d);
            let solved=self.world.resolve_capsule(
                p,Vec3::ZERO,cfg.radius,cfg.standing_height,cfg.max_slope_cos,0.,
            );
            if solved.feet.dist(p)>cfg.radius {return None}
            let lo=solved.feet+Vec3::UP*cfg.radius;
            let hi=solved.feet+Vec3::UP*cfg.standing_eye;
            if !self.world.has_los(center,lo)
                || !self.world.has_los(center,hi)
                || !self.world.has_los(hi,lo)
            {
                return None;
            }
            let mut scratch=Vec::new();
            if !self.world.can_stand_at(solved.feet,cfg.radius,cfg.standing_height,&mut scratch) {
                return None;
            }
            if (solved.hit_wall || solved.hit_ceiling)
                && (solved.feet-p).dot(p-center)< -1e-4
            {
                return None;
            }
            Some((solved.feet,forward.y.atan2(forward.x)))
        });
        self.leave_seat(ui);
        if let Some((pos,yaw))=at {
            let u=&mut self.units[ui];
            u.body.pos=pos;
            u.body.prev_pos=pos;
            u.body.yaw=yaw;
            u.body.prev_yaw=yaw;
            u.input.yaw=yaw;
            if ui == self.local {self.human_input.yaw=yaw}
        }
    }

    fn boarding_keyframe(&mut self,ui:usize,vi:usize,si:usize,t:Task) {
        let v=&self.vehicles[vi];
        let Some(seat)=self.vehicle_defs[v.class].seating.get(si,t.board) else {return};
        match t.action {
            MELEE=>{
                if let Some(k)=self.sandbox.boarding_melee {
                    self.beam_contacts.push((INSTANCE|v.handle,ui,k,1.));
                }
            }
            PLANT=>{
                let Some(marker)=seat.grenade else {return};
                let u=&mut self.units[ui];
                let i=u.active_grenade;
                if u.grenades[i]<=0 {return}
                if crate::weapons::throw_grenade(i,ui,u.team,v.world(marker),Vec3::ZERO,
                        &self.sandbox,&mut self.projectiles,&mut self.next_id).is_some(){
                    u.grenades[i]-=1;
                    let p=self.projectiles.last_mut().unwrap();
                    p.anchored=true;
                    p.attachment = Some(crate::projectile_effects::Attachment::boarding(v.handle,marker));
                    p.fuse_started=true;
                    if u.grenades[i]==0 {
                        if let Some(next)=u.grenades.iter().position(|&n|n>0){u.active_grenade=next}
                    }
                }
            }
            _=>{}
        }
    }

    /// Called once for each attached object, before unit controls run. An
    /// action can begin on the same tick as the previous animation ends.
    pub(crate) fn step_seat_task(&mut self,ui:usize)->bool{
        let Some(t)=self.units[ui].transit else {return false};
        let Some((vi,si))=self.seat_of(ui) else {self.leave_seat(ui);return true};
        let input=self.units[ui].input;
        let body=&mut self.units[ui].body;
        body.yaw=input.yaw;
        body.pitch=input.pitch;
        if t.action==IDLE {
            let u=&self.units[ui];
            if input.pressed(BTN_PICKUP){ self.request_exit(ui) }
            else if input.pressed(BTN_MELEE){ self.set_task(ui,MELEE); }
            else if input.pressed(BTN_GRENADE) && u.grenades[u.active_grenade]>0 { self.set_task(ui,PLANT); }
            return true;
        }
        let frame=t.elapsed(self.sim_tick);
        if t.entering() && t.board.is_none()
            && self.submit_seat_exit(ui,vi,si,t.action,frame as f32,input.pressed(BTN_PICKUP),input.pressed(BTN_MELEE)) {
            return true;
        }
        let v=&self.vehicles[vi];
        let d=&self.vehicle_defs[v.class];
        let Some(s)=d.seating.get(si,t.board) else {self.leave_seat(ui);return true};
        let clip=&self.seat_clips.paths[t.path];
        let target=v.occupants[si].filter(|&i|i!=ui);
        let rider=target.map_or(-1,|i|i32::from(!self.has_teams()||self.units[i].team!=self.units[ui].team));
        // SAFETY: scalar inputs/outputs only. The bridge runs the original
        // motor actions against a short-lived object table, with no callbacks.
        let flags=unsafe {h3_seat_channel(frame as i32,clip.roots.len() as i32,clip.key,t.action,
            s.flags,d.seats[si].flags,rider,d.physics_type())};
        if frame > 0 {self.seat_animation_events(ui,vi,t)}
        if flags&FACE!=0 {self.face_driver(ui,vi,si)}
        if !t.fired && flags&(EVICT|KEYFRAME)!=0 {
            self.units[ui].transit.as_mut().unwrap().fired=true;
            if flags&EVICT!=0 {
                if let Some(other)=target {
                    if !self.set_task(other,EJECT) {self.leave_seat(other)}
                }
            } else {
                self.boarding_keyframe(ui,vi,si,t);
            }
        }
        if flags&IMMEDIATE!=0 {
            if let Some(other)=target {self.finish_dismount(other)}
        }
        if flags&TRANSFER!=0 {
            self.units[ui].transit=None;
            self.mount_seat(ui,vi,si);
            if self.vehicles[vi].occupants[si]!=Some(ui) {self.leave_seat(ui)}
            return true
        }
        if flags&RELEASE!=0 {self.finish_dismount(ui);return true}
        if flags&(END|INTERRUPT)==0 {return true}
        if t.entering() && t.board.is_some() {
            if self.set_task(ui,BOARD) {
                // unit_action_vehicle_board_submit and the first update both
                // need frame zero (face, enemy check and launch eligibility).
                return self.step_seat_task(ui)
            }
            if !self.set_task(ui,IDLE) {self.finish_dismount(ui)}
        } else if t.action==MELEE {
            self.set_task(ui,IDLE);
        } else if t.action==PLANT {
            self.request_exit(ui)
        } else if t.exiting() || t.action==BOARD {
            if t.exiting() {
                self.finish_exit_task(ui,vi,si,t,frame);
            } else { self.finish_dismount(ui); }
        } else {
            self.units[ui].transit=None;
            return false
        }
        true
    }


}
