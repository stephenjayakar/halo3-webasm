//! Browser adapter for units/vehicles.cpp, vehicle_engine.cpp and the
//! per-type controllers. Game state owns occupants and controls. The WebAssembly
//! Havok host resolves each rigid chassis with the original convex children.
use std::collections::BTreeMap;
use serde::Deserialize;

use crate::{
    bvh::CollisionMesh,
    clock::{DT, TICK_HZ},
    damage::wrap_angle,
    data::Placement,
    game::{Simulation, BTN_PICKUP},
    math::{Vec3, yaw_pitch_to_dir},
    physics::{PlayerInput, BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_MELEE, BTN_SWITCH_WEAPON},
    sandbox::CompiledSandbox,
    source::Engine,
    weapons::{WeaponInstance, ZoomState},
};

// H3RF v7. The motion channel offsets are shared with web/src/packs.js.
pub const STRIDE: usize = 48;
pub const INSTANCE:u32=0x8000_0000;

#[derive(Clone, Debug, Deserialize)]
pub struct Seat {
    pub label: String,
    pub pos: Vec3,
    pub entries: Vec<Vec3>,
    #[serde(default)]
    pub entry_forward: Vec<Vec3>,
    pub radius: f32,
    pub speed: f32,
    pub turnover:f32,
    pub driver: bool,
    pub gunner: bool,
    pub flags: u32,
    pub component: u32,
    pub weapon: String,
    pub hud: String,
    pub pitch: [f32;2],
    pub camera: Vec<[f32;6]>,
    #[serde(default)]
    pub camera_flags:u16,
    #[serde(default)]
    pub acceleration:Option<[f32;19]>,
    pub anchor:Vec3,
    pub triggers: [Vec<Vec3>;2],
    #[serde(default)]
    pub mount: Option<crate::turret_aim::Mount>,
}

impl Seat {
    // units.cpp::unit_can_enter_seat, _unit_seat_invalid_for_player.
    pub fn player_valid(&self)->bool {self.flags & 0x10000 == 0}
}

#[derive(Debug, Deserialize)]
pub struct Bounds { pub min: Vec3, pub max: Vec3 }

#[derive(Debug, Deserialize)]
pub struct Point {
    pub(crate) pos: Vec3,
    pub(crate) radius: f32,
    pub(crate) flags:u32,
    pub(crate) friction:[f32;5],
}

#[derive(Clone, Debug, Deserialize)]
pub struct DetachSpec {
    pub weapon: String,
    pub damage: f32,
    #[serde(default)]
    pub custom_response_label: String,
    #[serde(default)]
    pub kills_object: bool,
    #[serde(default)]
    pub prompt_id: String,
    #[serde(default)]
    pub prompt: String,
}

#[derive(Debug, Deserialize)]
pub struct Definition {
    pub id: String,
    pub blip_size: i16,
    pub entry:crate::vehicle_entry::Definition,
    pub seating:crate::boarding::Seats,
    pub path: String,
    pub seats: Vec<Seat>,
    pub targets: Vec<crate::targeting::Marker>,
    pub kind: String,
    pub bounds: Bounds,
    pub planes: std::sync::Arc<Vec<Vec<[f32;4]>>>,
    #[serde(default)]
    pub proxy_layers: Vec<u32>,
    #[serde(default)]
    pub early_mover: Vec<crate::moving_ground::Region>,
    #[serde(skip)]
    pub platform_faces: Vec<[Vec3; 3]>,
    pub radius: f32,
    pub vitality: f32,
    pub flip_speed:[f32;2],
    pub vehicle_flags:u32,
    pub flip_message:String,
    pub object_radius:f32,
    pub object_offset:Vec3,
    pub material: String,
    #[serde(skip)]
    pub material_index: Option<i16>,
    pub visual:String,
    pub recharge:f32,
    pub recharge_max:f32,
    pub stun:f32,
    pub collision:[f32;10],
    pub biped_collision:[f32;10],
    #[serde(skip)]
    pub flash:Option<crate::sandbox::Flash>,
    #[serde(skip)]
    pub blast:Option<usize>,
    #[serde(skip)]
    pub collision_effect:Option<usize>,
    pub scale: f32,
    pub params: BTreeMap<String, f32>,
    #[serde(default)]
    pub fighter: Option<[f32;25]>,
    #[serde(default)]
    pub flight_controls: Option<crate::vehicle_flight::Controls>,
    #[serde(default)]
    pub scout: Option<crate::vehicle_scout::Definition>,
    #[serde(default)]
    pub chopper: Option<crate::vehicle_chopper::Definition>,
    #[serde(default)]
    pub vtol: Option<crate::vehicle_vtol::Definition>,
    pub seat_motion:crate::seat_motion::Definition,
    #[serde(default)]
    pub unit_flags:u32,
    #[serde(default)]
    pub boost_params:[f32;5],
    pub engine: [f32;2],
    pub gears: Vec<[f32;17]>,
    pub inertia:(Vec3,f32,Vec3,[f32;4]),
    pub suspension: Vec<(Vec3,f32,f32,f32)>,
    pub wheels: Vec<Point>,
    pub hover: Vec<Point>,
    #[serde(default)]
    pub emp_stun_time: f32,
    #[serde(default)]
    pub detach: Option<DetachSpec>,
    #[serde(skip)]
    pub multipliers: Vec<f32>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ride {
    pub handle: u32,
    pub seat: usize,
}

#[derive(Debug)]
pub struct Vehicle {
    pub spawn_parent: Option<crate::moving_ground::Attachment>,
    pub home: Vec3,
    pub home_rot: Vec3,
    pub pos: Vec3,
    pub rot: Vec3,
    pub previous: Vec3,
    pub previous_rot: Vec3,
    pub velocity: Vec3,
    pub angular: Vec3,
    pub handle: u32,
    pub class: usize,
    pub health: f32,
    pub emp_ticks: u16,
    pub last_hit:u32,
    pub respawn: u32,
    pub abandon: u32,
    pub inactive: u32,
    pub last_use: Option<u32>,
    pub occupants: Vec<Option<usize>>,
    pub weapons: Vec<[Option<WeaponInstance>;2]>,
    pub engine: Engine,
    pub(crate) drive:crate::vehicle_drive::Drive,
    pub(crate) flight:crate::vehicle_flight::State,
    pub(crate) scout:crate::vehicle_scout::State,
    pub(crate) chopper:crate::vehicle_chopper::State,
    pub(crate) vtol:crate::vehicle_vtol::State,
    pub seat_motion:crate::seat_motion::State,
    pub turn: f32,
    pub aim: [f32;2],
    pub previous_aim: [f32;2],
    pub component: u32,
    pub shot: u32,
    pub boost: u32,
    pub braking:i32,
    pub gravity: f32,
    pub commanded: bool,
    pub(crate) flip:crate::vehicle_flip::Flip,
}

pub fn axes(r: Vec3) -> [Vec3;3] {
    let forward=yaw_pitch_to_dir(r.x,r.y);
    let left=Vec3::new(-r.x.sin(),r.x.cos(),0.);
    let up=forward.cross(left);
    let (sin,cos)=r.z.sin_cos();
    [forward,left*cos+up*sin,up*cos-left*sin]
}

pub fn rotate(r: Vec3, point: Vec3) -> Vec3 {
    let [x,y,z]=axes(r);
    x*point.x + y*point.y + z*point.z
}

impl Vehicle {
    pub fn new(handle:u32, class:usize, place:&Placement, def:&Definition, sb:&CompiledSandbox)->Self {
        let weapons=def.seats.iter().map(|seat|{
            [sb.mounts.get(&seat.weapon).map(WeaponInstance::new),
             sb.mounts.get(&format!("{}#1",seat.weapon)).map(WeaponInstance::new)]
        }).collect();
        Self{
            spawn_parent:None,home:place.position,home_rot:place.rotation,pos:place.position,previous:place.position,
            rot:place.rotation,previous_rot:place.rotation,velocity:Vec3::ZERO,angular:Vec3::ZERO,handle,class,
            health:def.vitality,emp_ticks:0,last_hit:0,respawn:place.respawn.max(0) as u32*TICK_HZ as u32,
            abandon:place.extra.get("abandon").and_then(|v|v.as_u64()).unwrap_or(0) as u32*TICK_HZ as u32,
            last_use:None, inactive:0, occupants:vec![None;def.seats.len()],weapons,
            engine:Engine::default(),drive:Default::default(),flight:Default::default(),
                        scout:Default::default(),chopper:Default::default(),vtol:Default::default(),seat_motion:Default::default(),turn:0.,aim:[place.rotation.x,place.rotation.y],previous_aim:[place.rotation.x,place.rotation.y],
            shot:0,component:0,boost:0,braking:0,gravity:1.,commanded:false,flip:Default::default(),
        }
    }

    pub fn world(&self,p:Vec3)->Vec3 { self.pos + rotate(self.rot,p) }

    pub fn center(&self,def:&Definition)->Vec3 {
        self.world((def.bounds.min+def.bounds.max)*0.5)
    }

    /// Previous-tick Havok body used by weapon queries. Keep the hull
    /// material with the transformed shape across every physics refresh.
    pub fn collision_proxy(&self, def: &Definition, handle: u32, riders: u32) -> crate::rigid::Proxy {
        let center = self.center(def);
        crate::rigid::Proxy {
            handle,
            a: center,
            b: center,
            radius: ((def.bounds.max - def.bounds.min).len() * 0.5).max(def.radius),
            scale: def.scale,
            biped: false,
            corpse_id: 0,
            chassis: Some(crate::rigid::Chassis {
                instance: INSTANCE | self.handle,
                material: def.material_index,
                riders,
                position: self.pos,
                axes: axes(self.rot),
                planes: def.planes.clone(),
            }),
        }
    }

    pub fn occupied(&self)->bool {self.occupants.iter().any(Option::is_some)}
    pub fn active(&self)->bool {self.inactive==0 && self.health>0.}

    pub fn render(&self,def:&Definition,alpha:f32)->[f32;STRIDE] {
        let mask=self.occupants.iter().enumerate().fold(0u32,|m,(i,x)|m|((x.is_some() as u32)<<i));
        let mut out = [0.;STRIDE];
        out[..24].copy_from_slice(&[self.pos.x,self.pos.y,self.pos.z,self.rot.x,self.rot.y,self.rot.z,
         self.velocity.x,self.velocity.y,self.velocity.z,self.angular.x,self.angular.y,self.angular.z,
         self.class as f32,self.handle as f32,self.health/def.vitality,
         if def.kind=="turret" {2.} else if self.commanded {1.} else {0.},
         self.previous_aim[0]+wrap_angle(self.aim[0]-self.previous_aim[0])*alpha,
         self.previous_aim[1]+(self.aim[1]-self.previous_aim[1])*alpha,
         self.component as f32,self.turn,mask as f32,
         self.gravity,self.shot as f32,self.engine.rpm]);
        self.render_motion(def, alpha, &mut out);
        out
    }

    pub(crate) fn controllers(&mut self,d:&Definition,world:&CollisionMesh,input:Option<PlayerInput>,player:bool) {
        self.commanded=false;
        self.gravity = d.params.get("gravity scale").copied().filter(|g| *g>0.).unwrap_or(1.);
        // The packed physics type selects the same controller on both targets.
        match d.kind.as_str() {
            "turret"=>{},
            "human_jeep"|"human_tank"=>self.ground_drive(d,world,input),
            "alien_fighter"=>self.control_fighter(d,input,player),
            "alien_scout"=>self.control_scout(d,world,input,player),
            "chopper"=>self.control_chopper(d,world,input,player),
            "vtol"=>self.control_vtol(d,world,input,player),
            _=>debug_assert!(false,"unsupported vehicle class {}",d.kind),
        }
    }
}

impl Simulation {
    pub fn load_vehicles(&mut self) {
        self.vehicles.clear();
        self.next_vehicle=1;
        let vehicles = self.meta.items_for_mode(self.mode).vehicles;
        let mut slots = vec![None; vehicles.len()];
        for (scenario, p) in vehicles.iter().enumerate() {
            if !p.included(self.sandbox.swat.for_mode(self.mode)){continue;}
            let id = if let Some(variant) = self.sandbox.swat.for_mode(self.mode) {
                let Some(remap) = variant.remap_vehicle(&p.id) else { continue };
                remap
            } else { &p.id };
            if let Some(class)=self.vehicle_defs.iter().position(|d|d.id==id) {
                slots[scenario] = Some(self.vehicles.len());
                self.vehicles.push(Vehicle::new(self.next_vehicle,class,p,&self.vehicle_defs[class],&self.sandbox));
                self.next_vehicle+=1;
            }
        }
        for (p, &child) in vehicles.iter().zip(&slots) {
            let Some(child) = child else {continue};
            let Some(owner) = p.extra.get("spawn_parent").and_then(|v| v.as_u64()) else {continue};
            let Some(&Some(parent)) = slots.get(owner as usize) else {continue};
            if parent != child {
                let anchor = crate::moving_ground::Attachment::bind(
                    parent, &self.vehicles[parent], &self.vehicles[child]);
                self.vehicles[child].spawn_parent = Some(anchor);
            }
        }
    }

    pub fn seat_of(&self,ui:usize)->Option<(usize,usize)> {
        let ride=self.units.get(ui)?.ride?;
        let vi=self.vehicles.iter().position(|v|v.handle==ride.handle && v.active())?;
        Some((vi,ride.seat))
    }

    pub fn nearest_entry(&self,ui:usize)->Option<(usize,usize)> {
        self.entry_action(ui).map(|(vi,c)|(vi,c.seat))
    }

    pub fn mount_seat(&mut self,ui:usize,vi:usize,index:usize) {
        let (handle,seat_pos,vel) = {
            let v=&self.vehicles[vi];
            let seat=&self.vehicle_defs[v.class].seats[index];
            if !seat.player_valid() || v.occupants[index].is_some() {return;}
            if let Some(old)=self.units[ui].ride {
                if old.handle!=v.handle {return;}
            }
            (v.handle,v.world(seat.pos),v.velocity)
        };
        // source/motor/motor_animation.cpp::motor_task_enter_seat_internal:
        // entering a seat drops any left-hand dual weapon (action 47) and any
        // carried support / must-be-readied weapon (action 46).
        if self.units[ui].ride.is_none() {
            if self.units[ui].dual.is_some() {
                self.drop_dual_weapon(ui);
            }
            if self.sandbox.weapons[self.units[ui].primary.weapon_idx].support {
                if let Some(restored) = self.units[ui].stowed.take().or_else(|| self.units[ui].secondary.take()) {
                    let old = std::mem::replace(&mut self.units[ui].primary, restored);
                    self.toss_weapon(ui, old, false);
                }
            }
        }
        let v=&mut self.vehicles[vi];
        let seat_puts_away_personal = {
            let s = &self.vehicle_defs[v.class].seats[index];
            s.driver || s.gunner
        };
        let u=&mut self.units[ui];
        if let Some(old)=u.ride {
            if v.occupants[old.seat]==Some(ui) {
                v.occupants[old.seat]=None;
                for w in v.weapons[old.seat].iter_mut().flatten(){w.clear_target();}
            }
        }
        u.primary.clear_target();
        if seat_puts_away_personal {
            u.primary.cancel_reload();
            u.primary.charging = false;
            u.primary.charge_ticks = 0;
        }
        u.ride=Some(Ride{handle,seat:index});
        u.zoom=ZoomState::unzoomed();
        v.occupants[index]=Some(ui);
        v.last_use=Some(self.sim_tick);
        u.body.prev_pos=seat_pos;
        u.body.pos=seat_pos;
        u.body.vel=vel;
        u.body.grounded=false;
        self.face_driver(ui,vi,index);
    }

    pub fn leave_seat(&mut self,ui:usize) {
        self.units[ui].transit=None;
        let Some(ride)=self.units[ui].ride.take() else {return};
        let Some(v)=self.vehicles.iter_mut().find(|v|v.handle==ride.handle) else {return};
        let d=&self.vehicle_defs[v.class];
        let seat=&d.seats[ride.seat];
        if v.occupants[ride.seat]==Some(ui){
            v.occupants[ride.seat]=None;
            for w in v.weapons[ride.seat].iter_mut().flatten(){w.clear_target();}
        }
        v.last_use=Some(self.sim_tick);
        let cfg=&self.sandbox.biped;
        let center=v.center(d);
        let side=if seat.pos.y<0. {-1.} else {1.};
        let [forward,left,_]=axes(v.rot);
        let extent=(d.bounds.max-d.bounds.min)*0.5;
        let mut choices=Vec::new();
        // vehicles.cpp / units.cpp, try the authored entry side first and
        // require capsule clearance at the dismount point.
        for &entry in &seat.entries {
            let delta=v.world(entry)-center;
            let side=if delta.dot(left)<0. {-1.} else {1.};
            let beyond=(extent.y+cfg.radius-delta.dot(left).abs()).max(0.);
            choices.push(v.world(entry)+left*(side*beyond));
        }
        for dir in [left*side,-left*side,-forward,forward] {
            let r=if dir.dot(left).abs()>0.5 {extent.y} else {extent.x};
            choices.push(center+dir*(r+cfg.radius));
        }
        let mut exit=center+Vec3::UP*(extent.z+cfg.radius);
        for p in choices {
            let q=p+Vec3::UP*cfg.radius;
            let mut target=p;
            if let Some((z,n))=self.world.ground_height_below(q,d.radius+cfg.standing_height) {
                if n.z<=0. {continue;}
                target.z=z;
            }
            let resolved=self.world.resolve_capsule(target,Vec3::ZERO,cfg.radius,cfg.standing_height,0.,0.);
            if resolved.feet.dist(target)>cfg.radius {continue;}
            let dir=target+Vec3::UP*cfg.standing_eye-center;
            if self.world.raycast(center,dir.normalize_or_zero(),dir.len()).is_none() {
                exit=resolved.feet;
                break;
            }
        }
        let u=&mut self.units[ui];
        u.body.pos=exit;
        u.body.prev_pos=exit;
        u.body.vel=v.velocity;
        u.body.grounded=false;
    }

    pub fn seat_actions(&mut self,ui:usize,tick:u32,snaps:&[crate::weapons::UnitSnapshot])->bool {
        if self.step_seat_task(ui) {return true;}
        let mut input=self.units[ui].input;
        if let Some((vi,index))=self.seat_of(ui) {
            if self.submit_seat_exit(ui,vi,index,crate::seat_detach::STATE_IDLE,0.,
                input.pressed(BTN_PICKUP),input.pressed(BTN_MELEE)) {
                return true;
            }
        }
        if self.units[ui].ride.is_none() && input.pressed(BTN_PICKUP) {
            let ctx = self.pickup_action_context(ui);
            if let Some(vi) = ctx.flip_vehicle() {
                self.vehicles[vi].start_flip(self.units[ui].body.pos);
                self.suppress_interaction(ui);
                return true;
            }
            if let Some((v, choice)) = ctx.vehicle_seat() {
                return self.begin_entry(ui, v, choice);
            }
        }
        let Some((vi,index))=self.seat_of(ui) else {return false};
        if input.pressed(BTN_SWITCH_WEAPON) {
            if self.objective_item(ui).is_some() {
                return false;
            }
            let usage = self.units[ui].vit.resolved.map_or(3, |r| r.vehicle_usage);
            if usage == 1 {
                return true;
            }
            let v=&self.vehicles[vi];
            let n=v.occupants.len();
            let d=&self.vehicle_defs[v.class];
            if let Some(next)=(1..n).map(|s|(index+s)%n)
                .find(|&i|v.occupants[i].is_none()
                    && d.seats[i].player_valid()
                    && (usage != 2 || (!d.seats[i].driver && !d.seats[i].gunner))) {
                self.mount_seat(ui,vi,next);
            }
            return true;
        }
        let v=&mut self.vehicles[vi];
        let seat=&self.vehicle_defs[v.class].seats[index];
        input.pitch=input.pitch.clamp(seat.pitch[0],seat.pitch[1]);
        let b=&mut self.units[ui].body;
        b.yaw=input.yaw;
        b.pitch=input.pitch;
        self.units[ui].input.pitch=input.pitch;
        // Passengers retain their personal inventory. A horn is not a gun.
        if !seat.gunner && !seat.driver {return false;}
        if seat.weapon.is_empty() || v.emp_ticks > 0 { return true; }
        v.aim=[input.yaw,input.pitch];
        v.component=seat.component;
        if seat.weapon.ends_with("_horn") {
            if input.pressed(BTN_FIRE_PRIMARY) {v.shot+=1;}
            return true;
        }
        for alt in 0..2 {
            let v=&self.vehicles[vi];
            let seat=&self.vehicle_defs[v.class].seats[index];
            let Some(instance)=&v.weapons[index][alt] else {continue};
            let key=if alt==0 {seat.weapon.clone()} else {format!("{}#1",seat.weapon)};
            let weapon=&self.sandbox.mounts[&key];
            let look=yaw_pitch_to_dir(input.yaw,input.pitch);
            let gun=crate::turret_aim::GunPose::new(v,seat,look);
            let button=if alt==0 {BTN_FIRE_PRIMARY} else {BTN_FIRE_LEFT};
            let track=self.vehicle_defs[v.class].seating.get(index,None);
            let anchor=gun.anchor(track.map_or(seat.anchor,|t|t.anchor));
            let track_points=track.map_or(seat.camera.as_slice(),|t|t.camera_track.camera.as_slice());
            let eye=crate::turret_aim::camera_position(anchor,look,track_points);
            let tracking=weapon.automatic_lock();
            let lock=if tracking {self.auto_lock(ui,weapon,instance,eye,look)} else {None};
            let tip=gun.center(alt);
            let expired=instance.lock_target.is_some_and(|t|self.target_vehicles().lookup(t).is_none());
            let v=&mut self.vehicles[vi];
            let instance=v.weapons[index][alt].as_mut().unwrap();
            if expired {instance.clear_target();}
            if tracking {instance.set_automatic_lock(weapon,lock);}
            self.vits_buf.clear();
            self.vits_buf.extend(self.units.iter().map(|unit|unit.vit.clone()));
            let effects_before=self.vfx.len();
            let mut seed=self.rng.next_u64();
            let before=self.projectiles.len();
            let res=crate::weapons::step_weapon_firing(instance,weapon,ui,self.units[ui].team,self.mode,
                tip,look,input.held(button),false,false,&self.sandbox,&self.world,snaps,&mut self.vits_buf,
                &mut self.equipments,&mut self.projectiles,&mut self.vfx,&mut self.next_id,&mut seed,tick);
            for (unit,vit) in self.units.iter_mut().zip(self.vits_buf.drain(..)){unit.vit=vit;}
            if before!=self.projectiles.len() || res.fired_audio.is_some() {
                let tip=crate::turret_aim::place_shots(self,snaps,ui,vi,index,alt,&input,before,effects_before,seed as u32);
                let v=&mut self.vehicles[vi];
                let instance=v.weapons[index][alt].as_mut().unwrap();
                self.units[ui].last_fired_tick=tick;
                instance.marker_shots=instance.marker_shots.wrapping_add(1);
                v.shot=v.shot.wrapping_add(1);
                self.audio_events.push(crate::game::AudioEvent { source_id:None,
                    key:format!("vehicle/fire/{}/{index}/{alt}",v.class),
                    pos:if ui == self.local {None} else {Some([tip.x,tip.y,tip.z])},gain:1.,
                });
            }
            self.impulses.extend(res.impulses);
            self.corpse_cmds.extend(res.corpse_cmds);
            self.beam_contacts.extend(res.contacts);
        }
        true
    }

    pub fn move_vehicles(&mut self) {
        // Relative spawns (e.g. the two Mongooses) are free rigid bodies.
        // Only their next spawn point follows the base. Fixed objects also
        // follow the parent every Havok tick in sim_vehicle_attachment.
        for index in 0..self.vehicles.len() {
            if let Some([pos,rot,_,_]) = self.vehicles[index].spawn_parent
                .and_then(|a|a.follow(&self.vehicles,&self.vehicle_defs))
            {
                self.vehicles[index].home = pos;
                self.vehicles[index].home_rot = rot;
            }
        }
        for v in &mut self.vehicles {
            let d=&self.vehicle_defs[v.class];
            if v.inactive!=0 {
                if self.sim_tick>=v.inactive {
                    *v=Vehicle{pos:v.home,rot:v.home_rot,previous:v.home,previous_rot:v.home_rot,velocity:Vec3::ZERO,angular:Vec3::ZERO,
                        handle:self.next_vehicle,health:d.vitality,emp_ticks:0,last_hit:0,last_use:None,inactive:0,
                        braking:0,boost:0,turn:0.,drive:Default::default(),flight:Default::default(),
                        scout:Default::default(),chopper:Default::default(),vtol:Default::default(),seat_motion:Default::default(),shot:0,component:0,commanded:false,gravity:1.,flip:Default::default(),
                        aim:[v.home_rot.x,v.home_rot.y],previous_aim:[v.home_rot.x,v.home_rot.y],
                        engine:Engine::default(),weapons:d.seats.iter().map(|s|[
                          self.sandbox.mounts.get(&s.weapon).map(WeaponInstance::new),
                          self.sandbox.mounts.get(&format!("{}#1",s.weapon)).map(WeaponInstance::new)]).collect(),
                        occupants:vec![None;d.seats.len()],..*v};
                    self.next_vehicle+=1;
                }
                continue;
            }
            if v.pos.z<self.meta.kill_drop_top_z {v.health=0.;continue;}
            // objects/damage.cpp::damage_update_body. Recharge is capped at
            // the tag's maximum regenerating fraction, never downgrade armor.
            let cap=d.recharge_max*d.vitality;
            if d.recharge>0. && v.health<cap && self.sim_tick>v.last_hit+(d.stun*TICK_HZ) as u32 {
                v.health=(v.health+d.vitality*DT/d.recharge).min(cap);
            }
            if !v.occupied() && v.abandon>0 && v.last_use.is_some_and(|t|self.sim_tick-t>=v.abandon)
                && v.pos.dist(v.home)>d.radius {
                v.inactive=self.sim_tick+1;
                continue;
            }
            // source/units/units.cpp:1579, 2992-2999: EMP stun disables driver control
            // and seat acceleration power while counting down stun_ticks.
            let emp_disabled = v.emp_ticks > 0;
            if v.emp_ticks > 0 {
                v.emp_ticks -= 1;
            }
            let driver=d.seats.iter().zip(&v.occupants)
                .find_map(|(seat,id)|if seat.driver {*id} else {None});
            // units.cpp::unit_update_driver_and_gunner excludes passengers
            // undergoing an ejection. Mounting drivers can already accelerate.
            let driver=driver.filter(|&ui|!emp_disabled && !self.units[ui].transit.is_some_and(|t|t.action==185));
            let input=driver.map(|ui|self.units[ui].input);
            v.begin_motion(d,&self.world);
            if !v.update_flip(d){ v.controllers(d,&self.world,input,driver.is_some_and(|id| id < self.human_count)); }
            v.update_seat_motion(d,driver.is_some(),self.sim_tick);
            for u in self.units.iter_mut().filter(|u|u.ride.is_some_and(|r|r.handle==v.handle)){
                let pos=self.seat_clips.rider_position(u,v,d,self.sim_tick);
                let b=&mut u.body;
                b.prev_pos=b.pos;
                b.pos=pos;
                b.vel=v.velocity;
                b.grounded=false;
            }
        }
    }

    // The browser binding exposes dynamic rigid bodies but no character proxy.
    // Query the same convex children that the physics host installs. Expand each
    // plane by the support of the vertical player capsule in its local frame.
    pub fn vehicle_contacts(&mut self, kill_events: &mut Vec<(usize, Option<usize>, Option<String>, Option<String>)>) {
        let ff = self.friendly_fire_enabled();
        let cfg=&self.sandbox.biped;
        let mut vampirism_heals: Vec<(usize, f32)> = Vec::new();
        let mut local_hit = false;
        let mut local_kill = false;
        let vehicle_count = self.vehicles.len();
        let unit_count = self.units.len();
        for vi in 0..vehicle_count {
            if !self.vehicles[vi].active() { continue; }
            let class = self.vehicles[vi].class;
            if !self.vehicle_defs[class].platform_faces.is_empty() { continue; }
            let v_rot = self.vehicles[vi].rot;
            let v_pos = self.vehicles[vi].pos;
            let v_vel = self.vehicles[vi].velocity;
            let v_ang = self.vehicles[vi].angular;
            let [a,b,c] = axes(v_rot);
            let driver = self.vehicles[vi].occupants.iter().zip(&self.vehicle_defs[class].seats)
                .find_map(|(p,s)| if s.driver { *p } else { None });
            let reach = (self.vehicle_defs[class].bounds.max - self.vehicle_defs[class].bounds.min).len() * 0.5 + cfg.standing_height;
            let center = self.vehicles[vi].center(&self.vehicle_defs[class]);
            let col_eff = self.vehicle_defs[class].collision_effect;
            let biped_col = self.vehicle_defs[class].biped_collision;
            let veh_col = self.vehicle_defs[class].collision;
            let planes_arc = self.vehicle_defs[class].planes.clone();
            for i in 0..unit_count {
                if !self.units[i].alive || self.units[i].ride.is_some() || self.units[i].body.pos.dist_sq(center) > reach * reach {
                    continue;
                }
                let ally = driver.is_some_and(|drv| drv != i && self.units_are_allies(drv, i));
                let body = &mut self.units[i].body;
                let height = body.height(cfg);
                let half = (height * 0.5 - cfg.radius).max(0.);
                let mut impact = 0f32;
                let speed = body.vel.len();
                let mut hit_dir = 0.;
                for _ in 0..4 {
                    let mut touched = false;
                    'child: for planes in &*planes_arc {
                        let p = body.pos + Vec3::UP * (height * 0.5) - v_pos;
                        let mut push = f32::MAX;
                        let mut normal = Vec3::ZERO;
                        for &[x,y,z,w] in planes {
                            let n = a * x + b * y + c * z;
                            let depth = w + cfg.radius + half * n.z.abs() - p.dot(n);
                            if depth < -1e-5 { continue 'child; }
                            if depth < push { push = depth; normal = n; }
                        }
                        let relative = v_vel + v_ang.cross(p) - body.vel;
                        let to_player = (body.pos + Vec3::UP * (height * 0.5) - center).normalize_or_zero();
                        let closing_normal = relative.dot(normal);
                        let closing = if to_player.z < 0.65 {
                            closing_normal.max(relative.dot(to_player))
                        } else {
                            closing_normal
                        };
                        if closing > 0. {
                            if closing > impact {
                                impact = closing;
                                hit_dir = (-normal.y).atan2(-normal.x);
                            }
                            if closing_normal > 0. {
                                body.vel += normal * closing_normal;
                            }
                        }
                        if push > 1e-5 {
                            let r = self.world.resolve_capsule(body.pos, normal * push, cfg.radius, height, cfg.max_slope_cos, 0.);
                            body.pos = r.feet;
                            touched = true;
                        }
                        if normal.z >= cfg.max_slope_cos && !body.in_lift && closing_normal >= -1e-5 {
                            body.grounded = true;
                            body.air_ticks = 0;
                            body.ground_normal = normal;
                        }
                    }
                    if !touched { break; }
                }
                if let Some(didx) = col_eff {
                    if ally && !ff { continue; }
                    let effect = &self.sandbox.damage_effects[didx];
                    let effect_upper = if effect.damage_upper[1] > 0.0 { effect.damage_upper[1] } else { effect.damage_lower };
                    let u = &mut self.units[i];
                    let victim_vitality = u.vit.body * u.vit.body_max + u.vit.shield * u.vit.shield_max;
                    let (scale, nonlethal) = crate::source::collision_damage(
                        &biped_col,
                        &veh_col,
                        speed,
                        v_vel.len(),
                        impact,
                        ally,
                        effect_upper,
                        victim_vitality,
                    );
                    if scale > 0. {
                        let attacker = driver.filter(|&owner| owner != i);
                        let mut hit = crate::damage::apply_damage(
                            &mut u.vit,
                            cfg,
                            effect,
                            scale,
                            false,
                            false,
                            attacker,
                            hit_dir,
                            self.sim_tick,
                        );
                        if nonlethal && hit.killed {
                            u.vit.body = 0.0001;
                            hit.killed = false;
                        }
                        if !ally && hit.shield_damage > 0.0 {
                            if let Some(att) = attacker {
                                vampirism_heals.push((att, hit.shield_damage));
                            }
                        }
                        if attacker == Some(self.local) {
                            local_hit = true;
                        }
                        if hit.killed {
                            u.vit.death_reporting = [2, 3];
                            let dir = v_vel.normalize_or_zero();
                            u.body.vel = v_vel + dir * 1.6 + Vec3::UP * 1.2;
                            if attacker == Some(self.local) {
                                local_kill = true;
                            }
                            kill_events.push((
                                i,
                                attacker,
                                Some("Splatter".to_string()),
                                if !ally { Some("SPLATTER".to_string()) } else { None },
                            ));
                        }
                    }
                }
            }
        }
        for (att, dmg) in vampirism_heals {
            if att < self.units.len() {
                crate::damage::apply_vampirism(&mut self.units[att].vit, dmg);
            }
        }
        if local_hit && self.local < self.units.len() {
            self.units[self.local].hit_marker_ticks = 6;
        }
        if local_kill && self.local < self.units.len() {
            self.units[self.local].kill_marker_ticks = 10;
        }
    }

    pub fn damage_vehicles(&mut self,units:&[crate::weapons::UnitSnapshot],ev:&mut crate::weapons::ProjectileStepEvents) {
        use crate::weapons::{TransientVfx,VfxKind,apply_radial_damage};
        let indestructible = self.sandbox.swat.for_mode(self.mode).is_some_and(|v| v.map_override.indestructible_vehicles);
        let mut seen=0;
        let mut direct=true;
        loop {
            let end=ev.blasts.len();
            for i in 0..self.vehicles.len() {
                let v=&mut self.vehicles[i];
                if v.inactive!=0 {continue;}
                let d=&self.vehicle_defs[v.class];
                let p=v.center(d);
                let mut owner=None;
                let mut hit=|who:usize,k:usize,scale:f32|{
                    let effect=&self.sandbox.damage_effects[k];
                    if effect.emp && d.emp_stun_time > 0.0 && v.health > 0.0 {
                        // source/units/units.cpp:1224-1231 (unit_apply_emp)
                        v.emp_ticks = (d.emp_stun_time * TICK_HZ).round() as u16;
                    }
                    if indestructible || effect.shield_only || v.health<=0. {return;}
                    let amount=effect.damage_upper[1].max(effect.damage_lower)*scale*d.multipliers[k];
                    if amount>0. {
                        v.health=(v.health-amount).max(0.);
                        v.last_hit=self.sim_tick;
                        owner=Some(who);
                    }
                };
                if direct {
                    for &(key,who,k,scale) in &ev.contacts {
                        if key==INSTANCE|v.handle {hit(who,k,scale);}
                    }
                }
                for &(from,who,k) in &ev.blasts[seen..end] {
                    let effect=&self.sandbox.damage_effects[k];
                    let dist=(from.dist(p)-d.radius).max(0.);
                    let in_emp=effect.emp && effect.emp_radius>0.0 && dist<effect.emp_radius;
                    let in_dmg=dist<=effect.radius[1];
                    if (in_dmg || in_emp) && self.world.has_los(from,p){
                        let scale=if in_dmg {crate::damage::radial_damage_scale(effect,dist)} else {0.0};
                        hit(who,k,scale);
                    }
                }
                if v.health>0. {continue;}
                v.inactive=if v.respawn==0 {u32::MAX} else {self.sim_tick.saturating_add(v.respawn)};
                let occupants:Vec<_>=self.units.iter().enumerate()
                    .filter_map(|(i,u)|u.ride.filter(|r|r.handle==v.handle).map(|_|i)).collect();
                if let Some(who)=owner {
                    if let Some(f)=d.flash {
                        self.vfx.push(TransientVfx{kind:VfxKind::Explosion,pos:p,end_pos:p,
                            color:f.color,radius:f.radius,ttl:f.lifetime,max_ttl:f.lifetime});
                    }
                    crate::surface_hits::model_response(&self.sandbox, &d.visual, p,
                        v.handle, self.sim_tick, &mut ev.surface_hits);
                    ev.audio_events.push((format!("vehicle/death/{}",v.class),p));
                    if let Some(k)=d.blast {
                        apply_radial_damage(p,who,Some("Explosion"),&self.sandbox.damage_effects[k],
                            &self.sandbox.biped,&self.sandbox,&self.world,&mut self.equipments,
                            units,&mut self.vits_buf,self.mode,self.sim_tick,ev);
                    }
                }
                for ui in occupants {self.leave_seat(ui);}
            }
            if ev.blasts.len()==end {break}
            direct=false;
            seen=end;
        }
    }

    pub fn seat_camera_state(&self) -> &crate::seat_camera::SeatCameraState {
        &self.seat_camera
    }

    pub(crate) fn present_ride_camera(&mut self) {
        let start=crate::frame::HEADER;
        let dt=std::mem::take(&mut self.frame_dt);
        let prediction=self.online.as_ref().and_then(|n|n.prediction.as_deref()).filter(|p|p.unit.is_some());
        let Some(u0)=prediction.and_then(|p|p.unit.as_ref()).or_else(||self.units.get(self.local)) else {return};
        if !u0.alive {
            self.seat_camera.reset();
            return;
        }
        if self.render_buf.len()<start+crate::frame::CAMERA_STRIDE {return}
        let alpha=prediction.map_or_else(|| crate::source::display_fraction(self.clock.remainder()),|p|p.alpha());
        let yaw=self.render_buf[start+3];
        let pitch=self.render_buf[start+4];
        let b=&self.sandbox.biped;
        let wdef0=&self.sandbox.weapons[u0.primary.weapon_idx];
        let p0=u0.body.prev_pos.lerp(u0.body.pos,alpha);
        let crouch=self.render_buf[start+13];
        let height=b.standing_height+(b.crouching_height-b.standing_height)*crouch;
        let eye_z=b.standing_eye+(b.crouching_eye-b.standing_eye)*crouch;
        let eye=p0+Vec3::new(0.,0.,eye_z);
        let com=p0+Vec3::new(0.,0.,height*0.5);
        let refresh=if dt>0. {dt.recip().round() as u32} else {0};
        let unit_motor_program=if u0.body.grounded {
            crate::seat_camera::MOTOR_PROGRAM_GROUND
        } else {
            crate::seat_camera::MOTOR_PROGRAM_AIRBORNE
        };
        let mut input=crate::seat_camera::SeatCameraInput{
            dt,
            sim_tick:self.sim_tick as i32,
            leftover_ticks:alpha,
            refresh_rate:refresh,
            frame_interpolation:1,
            enter_transition_time:self.seat_clips.transition[0],
            exit_transition_time:self.seat_clips.transition[1],
            fov_scale:1.0,
            default_fov:b.fov_rad,
            crosshair_y:if self.centered_crosshair {0.0} else {self.sandbox.crosshair_y},
            unit_id:u0.spawn_seq as i32,
            unit_pos:[p0.x,p0.y,p0.z],
            unit_eye:[eye.x,eye.y,eye.z],
            unit_velocity:[u0.body.vel.x,u0.body.vel.y,u0.body.vel.z],
            unit_center_of_mass:[com.x,com.y,com.z],
            look_yaw:yaw,
            look_pitch:pitch,
            unit_fov:b.fov_rad,
            zoom_level:i32::from(u0.zoom.level),
            zoom_magnification:u0.zoom.magnification,
            weapon_fov_change_time:wdef0.zoom_time_s,
            weapon_uses_3p_camera:u32::from(wdef0.third_person),
            biped_pill_radius:b.radius,
            biped_standing_height:b.standing_height,
            biped_crouching_height:b.crouching_height,
            biped_crouched:u32::from(crouch>0.5),
            animation_state:u0.transit.map_or(0,|t|t.action),
            unit_motor_program,
            ..Default::default()
        };
        let mut track=&self.biped_camera;
        if let Some((vi,si))=self.seat_of(self.local) {
            let v=&self.vehicles[vi];
            let d=&self.vehicle_defs[v.class];
            let board=u0.transit.and_then(|t|t.board);
            let Some(seat)=d.seating.get(si,board) else {return};
            track=&seat.camera_track;
            let vp=v.previous.lerp(v.pos,alpha);
            let mut camera_marker=seat.anchor;
            if board.is_none() && d.seats[si].mount.is_some(){
                let pose=crate::turret_aim::GunPose::new(v,&d.seats[si],yaw_pitch_to_dir(yaw,pitch));
                let p=pose.anchor(seat.anchor)-v.pos;
                let [f,l,u]=axes(v.rot);
                camera_marker=Vec3::new(f.dot(p),l.dot(p),u.dot(p));
            }
            let anchor=vp+rotate(v.previous_rot,camera_marker).lerp(rotate(v.rot,camera_marker),alpha);
            let vcom=vp+rotate(v.previous_rot,d.inertia.0).lerp(rotate(v.rot,d.inertia.0),alpha);
            let [vf,_,vu]=axes(v.rot);
            input.vehicle_id=v.handle as i32;
            // Boarding seats occupy distinct indices from ride seats so
            // c_following_camera::update detects takeover (TRANSFER) as a seat change.
            input.seat_index=board.map_or(si, |bi| d.seats.len()+bi) as i32;
            input.seat_flags=seat.flags;
            input.vehicle_anchor=[anchor.x,anchor.y,anchor.z];
            input.vehicle_center_of_mass=[vcom.x,vcom.y,vcom.z];
            input.vehicle_velocity=[v.velocity.x,v.velocity.y,v.velocity.z];
            input.unit_motor_program=crate::seat_camera::MOTOR_PROGRAM_BIPED_VEHICLE;
            input.vehicle_forward=[vf.x,vf.y,vf.z];
            input.vehicle_up=[vu.x,vu.y,vu.z];
            // source/units/vehicles.cpp::vehicle_new assigns _motor_program_vehicle to all vehicles.
            input.vehicle_motor_program=crate::seat_camera::MOTOR_PROGRAM_VEHICLE;
            input.vehicle_type=d.physics_type();
            input.scout_camera_flags=d.scout.as_ref().map_or(0,|def|u32::from(def.camera_flags));
        }
        let out=self.seat_camera.step(&input,&track.camera,track.acceleration.as_ref(),Some(&self.world));
        // Only override the packed camera when mounted or actively transitioning
        // (e.g. post-dismount/ejection 0.5s 3P->1P pullback and blend<0.2 snap).
        // observer_update resolves both settled and transitioning FOVs.
        self.render_buf[start+5]=out.horizontal_fov;
        self.render_buf[start+30..start+34].copy_from_slice(&crate::source::projection(
            out.horizontal_fov, out.view_offset_vertical));
        if input.vehicle_id>=0 || out.is_transitioning() || out.is_third_person() {
            self.render_buf[start..start+3].copy_from_slice(&out.position);
            let (oyaw,opitch)=out.motion_yaw_pitch();
            self.render_buf[start+3]=oyaw;
            self.render_buf[start+4]=opitch;
            self.render_buf[start+7]=if out.is_third_person() {1.0} else {0.0};
        }
    }

    pub fn ride_hud(&self)->Option<serde_json::Value> {
        let (vi,index)=self.seat_of(self.local)?;
        let v=&self.vehicles[vi];
        let d=&self.vehicle_defs[v.class];
        let s=&d.seats[index];
        let t=self.units[self.local].transit;
        let board=t.and_then(|t|t.board);
        let label=d.seating.get(index,board).map(|s|&s.label).unwrap_or(&s.label);
        let rate_limited=s.driver&&d.flight_controls.is_some()&&board.is_none()&&!t.is_some_and(|t|t.exiting());
        Some(serde_json::json!({"id":d.id,"handle":v.handle,"class":v.class,"seat":index,
            "label":label,"hud":s.hud,"boarding":board,"motor_action":t.map(|t|t.action),
            "motor_frame":t.map(|t|t.elapsed(self.sim_tick)),"health":v.health/d.vitality,"speed":v.velocity.len(),
            "driver":s.driver&&board.is_none()&&!t.is_some_and(|t|t.action==185),
            "gunner":s.gunner&&board.is_none()&&!t.is_some_and(|t|t.action==185),"seats":d.seats.iter().filter(|s|s.player_valid()).count(),"gear":v.engine.gear,
            "throttle":v.engine.throttle,"rpm":v.engine.rpm,
            "boosting":v.boost>0 && v.boost<=(d.params.get("boost peak time").copied().unwrap_or(0.)*TICK_HZ) as u32,
            "trigger":self.units[self.local].input.held(BTN_FIRE_PRIMARY),
            "look":rate_limited.then_some([self.units[self.local].body.yaw,self.units[self.local].body.pitch])}))
    }
}
