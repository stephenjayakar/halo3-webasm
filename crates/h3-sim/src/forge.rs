//! Local map variants. The editor owns the spawn transforms. Havok owns
//! transforms of released objects, which must not drift into the save file.
//! See game/game_engine_sandbox.cpp and scenario/scenario_map_variant.cpp.
use crate::clock::DT;
use crate::data::Placement;
use crate::frame::{RenderFrame, PICKUP_STRIDE};
use crate::game::Simulation;
use crate::math::Vec3;
use crate::source::{self, Quota};
use crate::vehicles::{axes, rotate, Vehicle, STRIDE};
use serde::{Deserialize, Serialize};
use serde_json::{json,Value};
use std::collections::BTreeMap;

const MAX_OBJECTS:usize=640;
const HISTORY:usize=48;
type Result<T>=std::result::Result<T, &'static str>;

#[derive(Deserialize)]
pub struct Catalog {
    monitor:Monitor,
    palette:Vec<Entry>,
}

#[derive(Deserialize)]
struct Monitor {
    radius:f32, fov:f32, speed:f32, strafe:f32, accel:f32, decel:f32, precision:f32, flags:u32
}

#[derive(Deserialize)]
struct Entry {
    id:String,
    kind:String,
    maps:BTreeMap<String,(f32,u8)>,
    radius:f32,
    offset:Vec3,
    respawn:i32,
    abandon:i32,
    #[serde(skip)] mesh:u16,
    #[serde(skip)] origin:String,
}

#[derive(Clone,Serialize,Deserialize)]
struct Record {
    kind:String,
    id:String,
    position:Vec3,
    rotation:Vec3,
    respawn:i32,
    team:i32,
    #[serde(default)] spawn_flags:u32,
    #[serde(default)] abandon:i32,
}

#[derive(Serialize,Deserialize)]
struct Variant {
    version:u8,
    map:String,
    objects:Vec<Record>,
}

#[derive(Clone,Copy)]
struct Object {
    // A generation ID keeps Havok from associating a replaced object with a stale body.
    handle:u32,
    entry:usize,
    origin:Vec3, rotation:Vec3, respawn:i32, team:i32, flags:u32, abandon:i32,
    pos:Vec3, rot:Vec3,
}
impl Object {
    fn reset(&mut self,handle:u32){
        self.handle=handle;
        self.pos=self.origin;
        self.rot=self.rotation;
    }

    fn record(&self,e:&Entry)->Record {
        Record{kind:e.kind.clone(),id:e.id.clone(),position:self.origin,rotation:self.rotation,
               team:self.team,respawn:self.respawn,spawn_flags:self.flags,abandon:self.abandon}
    }

    fn placement(&self,e:&Entry)->Placement {
        let mut extra=BTreeMap::new();
        extra.insert("abandon".into(),json!(self.abandon));
        Placement{id:e.id.clone(),position:self.origin,rotation:self.rotation,scale:1.,
            spawn_flags:self.flags,respawn:self.respawn,team:self.team,fields:vec![],extra}
    }
}

#[derive(Clone,Copy)]
struct Hold {
    item:Object,
    old:Option<usize>,
    allowed:bool,
    distance:f32,
    velocity:Vec3,
}

pub struct Editor {
    catalog:Catalog,
    map:String,
    limit:f32,
    spent:f32,
    quotas:Vec<Quota>,
    items:Vec<Object>,
    // Physics state is transient. Saved variants and history keep the
    // intended spawn, never a partially settled suspension or a moving pose.
    cars:BTreeMap<u32,Vehicle>,
    held:Option<Hold>,
    target:Option<usize>,
    undo:Vec<Vec<Object>>,
    redo:Vec<Vec<Object>>,
    generation:u32,
    pub active:bool,
    eye:Vec3,
    last_eye:Vec3,
    velocity:Vec3,
    look:Vec3,
    // Exposed by the JSON export, separate from the active HUD event queue.
    pub json_buf:Vec<u8>,
}

fn finite(p:Vec3)->bool{p.len_sq().is_finite()}

fn constrain(p:Vec3,sim:&Simulation)->Vec3 {
    let [a,b]=sim.meta.bounds;
    Vec3::new(p.x.clamp(a.x,b.x),p.y.clamp(a.y,b.y),p.z.clamp(a.z.max(sim.meta.kill_drop_top_z),b.z))
}

fn cost(quotas:&mut [Quota], limit:f32, items:&[Object])->Result<f32>{
    if items.len()>MAX_OBJECTS {return Err("Map variant is full");}
    for q in quotas.iter_mut(){q.placed=0;}
    for item in items {
        let q=&mut quotas[item.entry];
        if q.placed>=q.limit{return Err("All objects of this type are on the map");}
        q.placed+=1;
    }
    let spent=source::editor_cost(quotas,f32::MAX);
    if spent>limit {return Err("Not enough budget");}
    Ok(spent)
}

impl Editor {
    pub fn new(mut catalog:Catalog,sim:&Simulation)->Result<Self>{
        let map=sim.meta.map.clone();
        let level = if sim.meta.scenario.is_empty() { &map } else { &sim.meta.scenario };
        let mut quotas=vec![];
        if catalog.palette.is_empty() || catalog.palette.len()>256 {return Err("Invalid palette");}
        for e in &mut catalog.palette {
            let sb=&sim.sandbox;
            e.mesh=match e.kind.as_str(){
                "vehicle"=>sim.vehicle_defs.iter().position(|d|d.id==e.id).map(|i|i as u16),
                "weapon"=>sb.weapon_idx(&e.id).map(|i|sb.weapons[i].mesh_idx),
                "equipment"=>sb.grenade_idx(&e.id).map(|i|sb.grenades[i].mesh_idx)
                    .or_else(||sb.equip_idx(&e.id).map(|i|sb.equipment[i].pickup_mesh_idx)),
                _=>None,
            }.ok_or("Missing palette definition")?;
            // Combined palette requested for both maps. Prefer the map's own
            // quota, then the sandbox scenario, then one authored elsewhere.
            let (origin,&(price,limit))=[level,"sandbox","riverworld","guardian"].iter()
               .find_map(|id|e.maps.get_key_value(*id)).or_else(||e.maps.first_key_value())
               .ok_or("Missing quota")?;
            if price<0. || limit==0 || !(0.0001..=32.).contains(&e.radius)||!finite(e.offset) {
                return Err("Invalid palette definition");
            }
            e.origin=origin.to_owned();
            quotas.push(Quota{price,limit,..Quota::default()});
        }
        let m=&catalog.monitor;
        if !(0.001..=2.).contains(&m.radius) || !(0.01..=3.13).contains(&m.fov) {return Err("Invalid monitor");}
        let mut state=Self{map,items:vec![],cars:BTreeMap::new(),catalog,quotas,limit:sim.meta.budget,spent:0.,generation:0,
            held:None,target:None,undo:vec![],redo:vec![],eye:Vec3::ZERO,last_eye:Vec3::ZERO,
            velocity:Vec3::ZERO,look:Vec3::ZERO,active:true,json_buf:vec![]};
        state.items=state.stock(sim)?;
        state.recount()?;
        state.resume(sim);
        Ok(state)
    }

    fn index(&self,kind:&str,id:&str)->Result<usize>{
        self.catalog.palette.iter().position(|e|e.kind==kind && e.id==id).ok_or("Unknown object")
    }

    fn stock(&self,sim:&Simulation)->Result<Vec<Object>> {
        let mut items=Vec::new();
        for (kind,list) in [("weapon",&sim.meta.weapons),("equipment",&sim.meta.equipment),("vehicle",&sim.meta.vehicles)] {
            for p in list {
                let entry=self.index(kind,&p.id)?;
                let e=&self.catalog.palette[entry];
                items.push(Object{entry,handle:0,origin:p.position,rotation:p.rotation,pos:p.position,
                    rot:p.rotation,respawn:p.respawn,team:p.team,flags:p.spawn_flags,
                    abandon:p.extra.get("abandon").and_then(Value::as_i64).map_or(e.abandon,|v|v as i32)});
            }
        }
        Ok(items)
    }

    fn recount(&mut self)->Result<()>{
        self.spent=cost(&mut self.quotas,self.limit,&self.items)?;
        Ok(())
    }

    fn new_handle(&mut self)->u32{
        // Handles cross the packed f32 boundary. Zero denotes a held object.
        self.generation=self.generation%0x00ff_ffff+1;
        self.generation
    }

    fn reset_bodies(&mut self){
        self.cars.clear();
        for i in 0..self.items.len(){
            let handle=self.new_handle();
            self.items[i].reset(handle);
        }
        self.held=None;
        self.target=None;
    }

    pub fn resume(&mut self,sim:&Simulation){
        let player=&sim.units[0];
        let p=player.body.eye_pos(&sim.sandbox.biped);
        self.eye=constrain(p,sim);
        self.look=Vec3::new(sim.human_input.yaw,sim.human_input.pitch,0.);
        self.last_eye=self.eye;
        self.velocity=Vec3::ZERO;
        self.active=true;
        self.reset_bodies();
    }

    fn checkpoint(&mut self){
        if self.undo.len()>=HISTORY {self.undo.remove(0);}
        self.undo.push(self.items.clone());
        self.redo.clear();
    }

    fn replace(&mut self,items:Vec<Object>)->Result<()>{
        // Fail transactionally. A bad local save must not touch any live quota.
        let mut quotas=self.quotas.clone();
        let spent=cost(&mut quotas,self.limit,&items)?;
        self.checkpoint();
        self.quotas=quotas;
        self.spent=spent;
        self.items=items;
        self.reset_bodies();
        Ok(())
    }

    pub fn load(&mut self,sim:&Simulation,bytes:&[u8])->Result<()>{
        let save:Variant=serde_json::from_slice(bytes).map_err(|_|"Invalid map variant")?;
        if save.version!=1 || save.map!=self.map {return Err("This variant belongs to another map or version");}
        if save.objects.len()>MAX_OBJECTS{return Err("Map variant is full");}
        let mut objects=Vec::with_capacity(save.objects.len());
        for r in save.objects {
            let entry=self.index(&r.kind,&r.id)?;
            if !finite(r.position)||!finite(r.rotation)||constrain(r.position,sim)!=r.position ||
                !(0..=255).contains(&r.respawn) || !(0..=8).contains(&r.team) || !(0..=32767).contains(&r.abandon) {
                return Err("Invalid object properties");
            }
            objects.push(Object{entry,handle:0,origin:r.position,rotation:r.rotation,
                pos:r.position,rot:r.rotation,respawn:r.respawn,team:r.team,flags:r.spawn_flags,abandon:r.abandon});
        }
        self.replace(objects)
    }

    fn new_item(&self,entry:usize)->Result<Object>{
        let e=self.catalog.palette.get(entry).ok_or("Unknown object")?;
        Ok(Object{entry,handle:0,origin:self.eye,rotation:Vec3::ZERO,pos:self.eye,
            rot:Vec3::new(self.look.x,0.,0.),respawn:e.respawn,team:8,flags:0,abandon:e.abandon})
    }

    fn start_hold(&mut self,mut item:Object,old:Option<usize>)->Result<()>{
        if old.is_none(){
            if self.items.len()>=MAX_OBJECTS{return Err("Map variant is full");}
            // sandbox_repeat_placement checks the preallocated quota before charging.
            let q=self.quotas[item.entry];
            if q.placed>=q.limit{return Err("All objects of this type are on the map");}
            if q.placed>=q.maximum_count && self.spent+q.price>self.limit{return Err("Not enough budget");}
        }
        let center=item.pos+rotate(item.rot,self.catalog.palette[item.entry].offset);
        let distance=source::editor_distance(if old.is_some(){self.eye.dist(center)}else{0.},0.);
        item.handle=0;
        self.held=Some(Hold{item,old,allowed:old.is_some(),distance,velocity:Vec3::ZERO});
        self.target=None;
        Ok(())
    }

    fn release(&mut self)->Result<()>{
        let Some(mut held)=self.held else{return Ok(())};
        if !held.allowed{return Err("Move the object into open space");}
        self.checkpoint();
        held.item.handle=self.new_handle();
        held.item.origin=held.item.pos;
        held.item.rotation=held.item.rot;
        if let Some(i)=held.old{self.items[i]=held.item;}else{self.items.push(held.item);}
        self.held=None;
        self.recount()
    }

    fn aimed(&self)->Result<usize>{self.target.ok_or("Aim at an object")}

    pub fn command(&mut self,sim:&Simulation,cmd:u32,param:u32)->Result<()>{
        match cmd {
            0=>if self.held.is_some(){self.release()?;}else{
                let i=self.aimed()?;
                self.start_hold(self.items[i],Some(i))?;
            },
            1=>{
                if self.held.is_some(){return Err("Place the current object first");}
                self.start_hold(self.new_item(param as usize)?,None)?;
            }
            2=>{
                let item=if let Some(h)=self.held{
                    self.release()?;
                    h.item
                }else{self.items[self.aimed()?]};
                self.start_hold(item,None)?;
            }
            3=>{
                let index=if let Some(h)=self.held.take(){h.old}else{Some(self.aimed()?)};
                if let Some(i)=index{
                    self.checkpoint();
                    self.items.remove(i);
                    self.recount()?;
                }
            }
            4=>self.held=None,
            5|6=>{
                if self.held.take().is_none(){
                    let (from,to)=if cmd==5{(&mut self.undo,&mut self.redo)}else{(&mut self.redo,&mut self.undo)};
                    let next=from.pop().ok_or(if cmd==5{"Nothing to undo"}else{"Nothing to redo"})?;
                    to.push(std::mem::replace(&mut self.items,next));
                    self.recount()?;
                    self.reset_bodies();
                }
            }
            7=>self.replace(self.stock(sim)?)?,
            8=>self.replace(vec![])?,
            9=>{
                if param>255{return Err("Invalid respawn time");}
                if let Some(h)=&mut self.held {h.item.respawn=param as i32;}
                else{
                    let i=self.aimed()?;
                    self.checkpoint();
                    self.items[i].respawn=param as i32;
                }
            }
            _=>return Err("Unknown action"),
        }
        self.focus(sim,0.,Vec3::ZERO,false);
        Ok(())
    }

    // Same axis order as c_sandbox_engine::rotate_object. WebGL and
    // simulation share yaw, pitch and roll (forward, left, up).
    fn rotate_item(rot:Vec3,view:Vec3,delta:Vec3)->Vec3{
        if delta==Vec3::ZERO{return rot;}
        let [forward,left,up]=axes(view);
        let turn=|mut v:Vec3|{
            for (axis,angle) in [(forward,delta.z),(-up,delta.x),(left,delta.y)] {
                let(s,c)=angle.sin_cos();
                v=v*c+axis.cross(v)*s+axis*(axis.dot(v)*(1.-c));
            }
            v
        };
        let [f,l,u]=axes(rot).map(turn);
        Vec3::new(f.y.atan2(f.x),f.z.atan2(f.x.hypot(f.y)),l.z.atan2(u.z))
    }

    pub fn publish(&mut self,handle:u32,pos:Vec3,rot:Vec3,velocity:Vec3,angular:Vec3)->bool {
        if !self.active || !finite(pos) || !finite(rot) || !finite(velocity) || !finite(angular){return false;}
        if handle==0 {
            if let Some(held)=&mut self.held{
                held.item.pos=pos;
                held.velocity=velocity;
                return true;
            }
            return false;
        }
        if let Some(obj)=self.items.iter_mut().find(|obj|obj.handle==handle){
            obj.pos=pos;obj.rot=rot;
            if let Some(v)=self.cars.get_mut(&handle){
                v.pos=pos;
                v.rot=rot;
                v.aim=[rot.x,rot.y];
                v.velocity=velocity;
                v.angular=angular;
            }
            true
        }else{false}
    }

    fn view(&self,sim:&Simulation)->Vec3 {
        self.last_eye.lerp(self.eye,source::display_fraction(sim.clock.remainder()))
    }

    fn focus(&mut self,sim:&Simulation,distance:f32,rotation:Vec3,tick:bool){
        let origin=self.view(sim);
        let forward=axes(self.look)[0];
        // c_sandbox_engine::shoot_probe_for_player uses the current edit reach.
        let far=self.held.map_or_else(||source::editor_distance(0.,0.),|h|source::editor_distance(h.distance,distance));
        let hit=sim.world.raycast(origin,forward,far);
        let mut best=hit.as_ref().map_or(far,|h|h.t);
        self.target=None;
        if let Some(h)=&mut self.held{
            // The original manipulator targets the center of the bounding sphere,
            // with a 2..10 WU reach. Adapt the environment-only Havok fixed
            // position query to the same collision triangles as the biped.
            let e=&self.catalog.palette[h.item.entry];
            h.distance=source::editor_distance(h.distance,distance);
            h.item.rot=Self::rotate_item(h.item.rot,self.look,rotation);
            let off=rotate(h.item.rot,e.offset);
            let target=origin+forward*h.distance.min(best);
            let delta=target-off-h.item.pos;
            // c_sandbox_engine::manipulate_object. Only recover a lost
            // object if it's outside the radius and not catching up.
            let moving=h.velocity.len_sq()>0.2 &&
                delta.normalize_or_zero().dot(h.velocity.normalize_or_zero())>0.6 &&
                delta.len_sq()<source::editor_distance(0.,0.).powi(2)*2.;
            let lost=delta.len_sq()>(9.*e.radius*e.radius).max(1.)&&!moving;
            let fixed=if e.kind=="vehicle" {sim.vehicle_defs[e.mesh as usize].kind=="turret"}
                      else{e.id.starts_with("powerup_")};
            if h.allowed && !lost && constrain(h.item.pos,sim)==h.item.pos{
                if tick {
                    if fixed {h.item.pos+=delta*0.3;}
                    else {h.velocity=source::editor_pull(delta,h.velocity);}
                }
                return;
            }
            h.allowed=false;
            h.velocity=Vec3::ZERO;
            h.item.pos=target-off;
            // havok_try_and_get_sphere_fixed_position doubles the search
            // radius on each failed attempt. Only accept a visible solution.
            let mut radius=e.radius.max(0.001);
            let mut probe=vec![];
            'search: for attempt in 0..4 {
                for &d in source::editor_search().iter().skip(usize::from(attempt!=0)){
                    let center=target+d*radius;
                    let pos=center-off;
                    if !finite(pos)||constrain(pos,sim)!=pos||center.dist(origin)<=self.catalog.monitor.radius+e.radius
                        ||center.dist(origin)>10.+e.radius|| (center-origin).dot(forward)<=0. {continue;}
                    sim.world.sphere_query(center,e.radius,&mut probe);
                    if probe.iter().any(|&idx|{
                        let t=&sim.world.tris[idx as usize];
                        crate::bvh::is_collidable_flags(t.flags) &&
                        center.dist(crate::math::closest_point_on_triangle(center,t.a,t.b,t.c))+0.001<e.radius
                    }) || !sim.world.has_los(origin,center){continue;}
                    h.allowed=true;
                    h.item.pos=pos;
                    break 'search;
                }
                radius*=2.;
            }
            return;
        }
        // An occluding wall prevents selecting a placement on the far side.
        for (i,o) in self.items.iter().enumerate(){
            let e=&self.catalog.palette[o.entry];
            let delta=o.pos+rotate(o.rot,e.offset)-origin;
            let along=delta.dot(forward);
            let chord=e.radius*e.radius-delta.cross(forward).len_sq();
            if chord>=0. && along>0. {
                let near=(along-chord.sqrt()).max(0.);
                if near<best {
                    best=near;
                    self.target=Some(i);
                }
            }
        }
    }

    // character_physics_update_input_datum_initialize_flying supplies the
    // scaled throttle. The velocity update itself runs in the original C++.
    pub fn step(&mut self,sim:&mut Simulation,dt:f32,movement:Vec3,look:Vec3,
                precision:bool,distance:f32,rotation:Vec3)->u32{
        if !finite(movement)||!finite(look)||!finite(rotation)||!distance.is_finite(){return 0;}
        self.look=Vec3::new(look.x,look.y.clamp(-1.55,1.55),0.);
        let m=&self.catalog.monitor;
        let count=sim.clock.advance(dt.clamp(0.,0.1));
        let throttle=movement.clamp_len(1.);
        let speed=if precision{m.precision}else{1.};
        let desired=Vec3::new(throttle.x*m.speed,throttle.y*m.strafe,throttle.z*m.strafe)*speed;
        let accel=(m.decel+(m.accel-m.decel)*throttle.len())*speed;
        for _ in 0..count {
            source::fly(&mut self.velocity,&axes(self.look),desired,accel,m.flags);
            self.last_eye=self.eye;
            let out=sim.world.sphere_bounce(self.eye,self.velocity,m.radius,DT,0.,0.);
            self.eye=constrain(out.pos,sim);
            self.velocity=out.vel;
            sim.sim_tick+=1;
        }
        if count>0 {
            for i in 0..self.items.len(){
                if self.items[i].pos.z<sim.meta.kill_drop_top_z {
                    let next=self.new_handle();
                    self.items[i].reset(next);
                }
            }
        }
        self.focus(sim,distance,rotation,count!=0);
        if count>0 {
            let hidden=self.held.and_then(|h|h.old);
            for (idx,item) in self.items.iter().enumerate(){
                let e=&self.catalog.palette[item.entry];
                if e.kind!="vehicle" || Some(idx)==hidden {continue;}
                let class=e.mesh as usize;
                let def=&sim.vehicle_defs[class];
                let car=self.cars.entry(item.handle).or_insert_with(||{
                    Vehicle::new(item.handle,class,&item.placement(e),def,&sim.sandbox)
                });
                car.last_use=Some(sim.sim_tick);
                // Use the same unoccupied controller and compliant tires as
                // play mode. Held objects stay under the manipulation motor.
                for _ in 0..count {
                    car.begin_motion(def,&sim.world);
                    car.controllers(def,&sim.world,None,false);
                }
            }
            self.cars.retain(|_,v|v.last_use==Some(sim.sim_tick));
        }
        self.render(sim);
        count
    }

    pub fn render(&self,sim:&mut Simulation){
        let mut cam=[0.;crate::frame::CAMERA_STRIDE];
        let p=self.view(sim);
        cam[..6].copy_from_slice(&[p.x,p.y,p.z,self.look.x,self.look.y,self.catalog.monitor.fov]);
        cam[7]=1.;
        cam[30..].copy_from_slice(&crate::source::projection(self.catalog.monitor.fov,0.));
        cam[16]=-1.;cam[17]=-1.;
        let mut pickups=Vec::<[f32;PICKUP_STRIDE]>::with_capacity(self.items.len());
        let mut vehicles=Vec::<[f32;STRIDE]>::new();
        let hidden=self.held.and_then(|h|h.old);
        for (i,item) in self.items.iter().chain(self.held.iter().map(|h|&h.item)).enumerate(){
            if Some(i)==hidden{continue;}
            let e=&self.catalog.palette[item.entry];
            let p=item.pos;let r=item.rot;
            let selected=Some(i)==self.target || item.handle==0;
            let held=self.held.filter(|_|item.handle==0);
            let v=held.map_or(Vec3::ZERO,|h|h.velocity);
            // Zero denotes the cursor's body, -1 is an invalid preview only.
            let id=if held.is_some_and(|h|!h.allowed){-1.}else{item.handle as f32};
            if e.kind=="vehicle"{
                let def=&sim.vehicle_defs[e.mesh as usize];
                if let Some(v)=self.cars.get(&item.handle) {
                    vehicles.push(v.render(def,source::display_fraction(sim.clock.remainder())));
                    continue;
                }
                let mut row=[0.;STRIDE];
                row[..6].copy_from_slice(&[p.x,p.y,p.z,r.x,r.y,r.z]);
                row[12]=e.mesh as f32;
                row[13]=id;
                row[14]=1.;
                row[15]=if def.kind=="turret"{2.}else if held.is_some(){1.}else{0.};
                row[6..9].copy_from_slice(&[v.x,v.y,v.z]);
                row[16]=r.x;
                row[17]=r.y;
                row[21]=if held.is_some(){0.}else{1.};
                vehicles.push(row);
            }else{
                pickups.push([p.x,p.y,p.z,r.x,r.y,r.z,e.mesh as f32,1.,0.,
                    if selected{1.}else{0.},id,v.x,v.y,v.z,0.]);
            }
        }
        let scenery=sim.scenery.iter().map(|obj|obj.render()).collect::<Vec<_>>();
        RenderFrame{tick:sim.sim_tick,match_over:false,camera:&cam,units:&[],pickups:&pickups,projectiles:&[],
            equipment:&[],vfx:&[],scenery:&scenery,vehicles:&vehicles,channels:&[],transits:&[]}.pack(&mut sim.render_buf).expect("bounded editor frame");
    }

    pub fn play(&mut self,sim:&mut Simulation,bots:u32,seed:u32)->Result<()>{
        self.release()?;
        // Replace only placement arrays for the reset. The stock scenario is
        // untouched when the user leaves Forge or reverts a map.
        let base=(std::mem::take(&mut sim.meta.weapons),std::mem::take(&mut sim.meta.equipment),std::mem::take(&mut sim.meta.vehicles));
        for item in &self.items {
            let e=&self.catalog.palette[item.entry];
            let placement=item.placement(e);
            let list=match e.kind.as_str(){
                "vehicle"=>&mut sim.meta.vehicles,
                "weapon"=>&mut sim.meta.weapons,
                _=>&mut sim.meta.equipment,
            };
            list.push(placement);
        }
        sim.reset_match(bots,0,seed);
        (sim.meta.weapons,sim.meta.equipment,sim.meta.vehicles)=base;
        let b=&sim.sandbox.biped;
        let feet=self.eye-Vec3::UP*b.standing_eye;
        let p=sim.world.resolve_capsule(feet,Vec3::ZERO,b.radius,b.standing_height,b.max_slope_cos,0.);
        let body=&mut sim.units[0].body;
        if p.feet.z>sim.meta.kill_drop_top_z && p.feet.dist(feet)<b.standing_height {
            body.pos=p.feet;body.prev_pos=p.feet;body.grounded=p.grounded;
        }
        body.yaw=self.look.x;body.prev_yaw=self.look.x;
        body.pitch=self.look.y;body.prev_pitch=self.look.y;
        sim.human_input.yaw=body.yaw;
        sim.human_input.pitch=body.pitch;
        sim.pack_render_frame();
        self.active=false;
        Ok(())
    }

    pub fn selected(&self)->i32{
        self.target.map_or(-1,|i|i as i32)
    }

    pub fn describe(&mut self,save:bool)->usize {
        let palette=&self.catalog.palette;
        self.json_buf=if save {
            let objects=self.items.iter().map(|o|o.record(&palette[o.entry])).collect();
            serde_json::to_vec(&Variant{version:1,map:self.map.clone(),objects})
        }else{
            let rows=self.quotas.iter().zip(palette).map(|(q,e)|json!({
                "id":e.id,"kind":e.kind,"price":q.price,"placed":q.placed,"limit":q.limit,"source":e.origin
            })).collect::<Vec<_>>();
            let current=self.held.map(|h|h.item).or_else(||self.target.map(|i|self.items[i]));
            let selected=current.map(|o|json!({"entry":o.entry,"handle":o.handle,
                "respawn":o.respawn,"position":o.pos,"rotation":o.rot}));
            serde_json::to_vec(&json!({"map":self.map,"count":self.items.len(),"budget":self.limit,
                "spent":self.spent,"selected":selected,"palette":rows,"holding":self.held.is_some(),
                "distance":self.held.map(|h|h.distance),"valid":self.valid(),
                "undo":self.undo.len(),"redo":self.redo.len()}))
        }.unwrap_or_default();
        self.json_buf.len()
    }
    pub fn valid(&self)->bool{self.held.is_none_or(|h|h.allowed)}
}
