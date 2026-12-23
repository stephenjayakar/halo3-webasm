//! Bridge between the tick snapshot and the local mp_bots.cpp / SDK driver.
//! No dynamic object, navigation or Rust allocation survives an FFI call.
//! The persistent controller is private POD with no pointers.
use crate::{
    bots::{BotBrain, BotUnitView, NavGraph, NavEdgeKind},
    bvh::CollisionMesh,
    game::{Unit, BTN_PICKUP},
    math::Vec3,
    physics::{PlayerInput,BTN_CROUCH,BTN_FIRE_LEFT,BTN_FIRE_PRIMARY,BTN_JUMP,BTN_SWITCH_WEAPON},
    sandbox::{CompiledSandbox, GRAVITY},
    vehicles::{axes, rotate, Definition, Ride, Seat, Vehicle},
};
use std::ffi::c_void;

#[repr(C)]
struct VehicleView {
    position:Vec3,
    center:Vec3,
    velocity:Vec3,
    forward:Vec3,
    radius:f32,
    vitality:f32,
    damage:f32,
    kind:i32,
}

impl VehicleView {
    fn new(v:&Vehicle, d:&Definition,tick:u32)->Self {
        let vitality=if v.active() {v.health/d.vitality} else {0.};
        Self { position:v.pos,center:v.center(d),velocity:v.velocity, forward:axes(v.rot)[0],
            radius:d.radius,vitality,
            damage:if v.last_hit>0 && tick.saturating_sub(v.last_hit)<=1 {(1.-vitality).max(0.)} else {0.},
            kind:d.physics_type()}
    }
}

#[repr(C)]
struct Role {driver:i32,gunner:i32,has_driver:i32,armed_driver:i32,separate_gunner:i32}
impl Role {
    fn new(d:&Definition,seat:&Seat)->Self{
        Self {driver:seat.driver.into(),gunner:seat.gunner.into(),
            has_driver:d.seats.iter().any(|s|s.driver).into(),
            armed_driver:d.seats.iter().any(|s|s.driver && s.gunner).into(),
            separate_gunner:d.seats.iter().any(|s|!s.driver && s.gunner).into()}
    }
}

#[repr(C)]
struct Entry {
    role:Role,team_game:i32,friendly:i32,friendly_driver:i32,full_crew:i32,human_driver:i32,honking:i32,
    recruit:i32, under_fire:i32, close_combat:i32, attempt:i32,
    trip:f32,radius:f32,here:Vec3,at:Vec3,facing:Vec3,
}
#[repr(C)]
struct Contact {
    feet:Vec3,target:Vec3,range:f32,unit:i32,vehicle:i32,tank:i32
}
#[repr(C)]
struct Request {
    role:Role,
    tick:i32,slot:i32,fresh:i32,teams:i32,crewed:i32,has_driver:i32,recruit:i32,ally_near:i32,
    human_approaching:i32,has_passenger:i32,close_combat:i32,damaged:i32,last_fired:i32,ready:i32,bomb_safe:i32,difficulty:i32,
    seed:u32,yaw:f32,pitch:f32,strafe_dir:f32,shields:f32,projectile_speed:f32,gravity:f32,
    eye:Vec3,destination:Vec3,recruit_pos:Vec3,enemy:Contact,
}
#[repr(C)]
#[derive(Default)]
struct Response {
    forward:f32,left:f32,yaw:f32,pitch:f32,
    jump:i32,crouch:i32,primary:i32,secondary:i32,dismount:i32,wedged:i32
}
#[repr(C)]
struct Hit {point:Vec3,normal:Vec3,fraction:f32}
#[repr(C)]
struct Waypoint {position:Vec3, link:i32}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct HumanMember { pos: Vec3, vel: Vec3, vehicle: i32, honking: i32, driver: i32 }
struct HumanQueries(u32);
impl HumanQueries {
    fn near(&self) -> bool { self.0 & 1 != 0 }
    fn driving(&self) -> bool { self.0 & 2 != 0 }
    fn honking(&self) -> bool { self.0 & 4 != 0 }
    fn approaching(&self) -> bool { self.0 & 8 != 0 }
}

const _:() = {
    assert!(size_of::<Entry>()==104 && size_of::<VehicleView>()==64);
    assert!(size_of::<Request>()==188 && size_of::<Response>()==40);
    assert!(size_of::<Hit>()==28 && size_of::<Waypoint>()==16);
};

unsafe extern "C" {
    fn h3_bot_humans(members: *const HumanMember, count: i32, id: i32, pos: &Vec3) -> u32;
    fn h3_bot_approach(here:&Vec3,eye:&Vec3,goal:&Vec3,marker:&Vec3,throwing:i32,io:&mut [f32;4]);
    fn h3_bot_entry(v:&VehicleView,q:&Entry,goal:&mut Vec3)->f32;
    fn h3_bot_drive(storage:*mut u32,mesh:*const c_void,nav:*const c_void,
                    views:*const VehicleView,count:i32,parent:i32,candidates:*const Vec3,n:i32,
                    query:&Request,out:&mut Response);
}

// SAFETY: only called synchronously by the C++ Scene wrapping the supplied
// world snapshot. Hit may point to uninitialized C++ stack storage.
#[no_mangle]
unsafe extern "C" fn h3_driver_ray(mesh:*const c_void,from:&Vec3,ray:&Vec3,
                                 ground:bool,hit:*mut Hit)->bool {
    let world=unsafe{&*mesh.cast::<CollisionMesh>()};
    let len=ray.len();
    if len<=f32::EPSILON {return false;}
    let dir=*ray*len.recip();
    let result=if ground {world.raycast(*from,dir,len)} else {world.projectile_ray(*from,dir,len)};
    let Some(h)=result else{return false};
    unsafe{hit.write(Hit{point:h.pos,normal:h.normal,fraction:h.t/len})};
    true
}

// SAFETY: as above. Never return a partial A* path as a connected leg.
// The supplied audit_vehicle_route then sweeps the actual vehicle width.
#[no_mangle]
unsafe extern "C" fn h3_driver_route(nav:*const c_void,from:&Vec3,to:&Vec3,_width:f32,
                                     out:*mut Waypoint,cap:i32)->i32 {
    let graph=unsafe{&*nav.cast::<NavGraph>()};
    let (Some(first),Some(last))=(graph.nearest_node(*from),graph.nearest_node(*to)) else{return 0};
    let mut path=Vec::new();
    if cap<2 || !graph.drive_path(first,last,&mut path) || path.len()>cap as usize {return 0}
    let count=path.len().max(2);
    for i in 0..count {
        let position=if i==0 {*from} else if i==count-1 {*to} else {graph.nodes[usize::from(path[i])].pos};
        unsafe{out.add(i).write(Waypoint{position,link:-1})};
    }
    count as i32
}

#[derive(Clone,Copy,Debug)]
struct Choice {
    ride:Ride, goal:Vec3, marker:Vec3, since:u32, attempt:i32
}
#[derive(Clone,Debug,Default)]
pub(crate) struct Pilot {
    entry:Option<Choice>,
    mounted:Option<Ride>,
    control:bool,
    close_until:u32,
    avoid:[(u32,u32);8],
    avoid_next:usize,
    state:Option<Box<[u32;384]>>,
}

impl Pilot {
    pub(crate) fn goal(&self)->Option<Vec3>{self.entry.map(|e|e.goal)}
    pub(crate) fn controlled(&self)->bool {self.control}
    pub(crate) fn wants(&self,ride:Ride)->bool {self.entry.is_some_and(|e|e.ride==ride)}
    fn avoid_vehicle(&mut self,handle:u32,until:u32) {
        self.avoid[self.avoid_next]=(handle,until);
        self.avoid_next=(self.avoid_next+1)%self.avoid.len();
    }
}

struct Claim {team:i32, seat:Ride, owner:usize, distance:f32}

pub(crate) struct Traffic<'a> {
    vehicles:&'a [Vehicle],
    classes:&'a [Definition],
    units:&'a [Unit],
    human_count:usize,
    nav:&'a NavGraph,
    world:&'a CollisionMesh,
    sandbox:&'a CompiledSandbox,
    tick:u32,
    views:Vec<VehicleView>,
    claims:Vec<Claim>,
    candidates:Vec<Vec3>,
}

impl<'a> Traffic<'a> {
    pub(crate) fn new(vehicles:&'a [Vehicle],classes:&'a [Definition],units:&'a [Unit],human_count:usize,
                      nav:&'a NavGraph,world:&'a CollisionMesh,sandbox:&'a CompiledSandbox,tick:u32)->Self {
        Self {vehicles,classes,units,human_count,nav,world,sandbox,tick,
              views:vehicles.iter().map(|v|VehicleView::new(v,&classes[v.class],tick)).collect(),
              claims:Vec::new(),candidates:Vec::new()}
    }

    fn mounted(&self,u:&Unit)->Option<(usize,usize)> {
        let ride=u.ride?;
        let vi=self.vehicles.iter().position(|v|v.handle==ride.handle && v.active())?;
        Some((vi,ride.seat))
    }

    fn driver(&self,vi:usize)->Option<usize> {
        let v=&self.vehicles[vi];
        self.classes[v.class].seats.iter().zip(&v.occupants).find_map(|(seat,ui)|if seat.driver{*ui}else{None})
    }

    fn ally(&self,me:usize,other:usize)->bool{
        me!=other && self.units[me].team>=0 && self.units[other].team==self.units[me].team
    }

    // mp_bots.cpp::nearby_gunner.
    fn recruit(&self,me:usize,at:Vec3)->Option<usize>{
        self.units.iter().enumerate()
            .filter(|(j,u)|self.ally(me,*j) && u.alive && u.ride.is_none() && at.dist(u.body.pos)<22.)
            .min_by(|(_,a),(_,b)|a.body.pos.dist_sq(at).total_cmp(&b.body.pos.dist_sq(at))).map(|(i,_)|i)
    }

    fn humans(&self, me: usize, v: &Vehicle) -> HumanQueries {
        let mut team = [HumanMember::default(); 8];
        let mut count = 0;
        for (i, u) in self.units.iter().take(self.human_count).enumerate() {
            if !u.alive || !self.ally(me, i) { continue; }
            let driver = self.mounted(u).is_some_and(|(vi,si)| {
                self.classes[self.vehicles[vi].class].seats[si].driver
            });
            team[count] = HumanMember {
                pos: u.body.pos, vel: u.body.vel,
                vehicle: u.ride.map_or(-1, |r| r.handle as i32),
                honking: u.input.held(BTN_FIRE_PRIMARY).into(), driver: driver.into(),
            };
            count += 1;
        }
        HumanQueries(unsafe { h3_bot_humans(team.as_ptr(), count as i32, v.handle as i32, &v.pos) })
    }

    // Give this bot a seat to walk to. Defer actual mounting to the normal
    // unit interaction stage, after claims and inputs from all players exist.
    pub(crate) fn prepare(&mut self,i:usize,brain:&mut BotBrain,me:&BotUnitView<'_>){
        if !me.alive {return}
        let pilot=&mut brain.pilot;
        if brain.hidden_grace_ticks==38 && me.pos.dist(brain.last_known_target_pos)<15. {
            pilot.close_until=self.tick+23;
        }
        pilot.control=false;
        if let Some((vi,si))=self.mounted(&self.units[i]){
            let seat=&self.classes[self.vehicles[vi].class].seats[si];
            pilot.control=seat.driver||seat.gunner;
            pilot.entry=None;
            return
        }
        let left=pilot.mounted.take().is_some();
        let prev=pilot.entry.take();
        let mut best=0.;
        for (vi,v) in self.vehicles.iter().enumerate(){
            if !v.active() || me.pos.dist(v.pos)>22. ||
               v.occupants.iter().flatten().any(|&j|!self.ally(i,j)) ||
               pilot.avoid.iter().any(|&(h,until)|h==v.handle && self.tick<until){continue}
            let mut attempt=0;
            let mut since=self.tick;
            if let Some(old)=prev.filter(|e|e.ride.handle==v.handle){
                since=old.since;
                attempt=old.attempt;
                let age=self.tick.saturating_sub(since);
                if age>30 && me.pos.dist(old.marker)<2.4 {attempt+=1;since=self.tick;}
                if age>240 || attempt>=6 {pilot.avoid_vehicle(v.handle,self.tick+600);continue}
            }
            let d=&self.classes[v.class];
            if v.flip.active() || v.is_flipped(d,self.sandbox) {continue}
            let driver=self.driver(vi);
            let people=self.humans(i,v);
            if driver.is_none() && people.near(){continue}
            let recruit=self.recruit(i,v.pos);
            let has_gunner=d.seats.iter().zip(&v.occupants).any(|(s,id)|s.gunner&&!s.driver&&id.is_some());
            for (si,seat) in d.seats.iter().enumerate(){
                if !seat.player_valid() || v.occupants[si].is_some(){continue}
                let ride=Ride{handle:v.handle,seat:si};
                // team_mind.h::can_claim allows a significantly closer ally to preempt.
                if me.team>=0 && self.claims.iter().any(|c|c.seat==ride && c.team==me.team &&
                        c.owner!=i && me.pos.dist(v.pos)+1.5>=c.distance) {continue}
                for (mi,&p) in seat.entries.iter().enumerate(){
                    let marker=v.world(p);
                    let facing=seat.entry_forward.get(mi).copied().map(|a|rotate(v.rot,a)).unwrap_or_default();
                    let q=Entry{ role:Role::new(d,seat), team_game:(me.team>=0).into(),
                        friendly:v.occupied().into(),friendly_driver:driver.is_some().into(),
                        full_crew:(driver.is_some() && has_gunner).into(),human_driver:people.driving().into(),
                        honking:people.honking().into(),
                        recruit:recruit.map_or(-1,|j|j as i32),under_fire:me.took_recent_damage.into(),
                        close_combat:(self.tick<pilot.close_until).into(),attempt,
                        trip:-1.,radius:seat.radius,here:me.pos,at:marker,facing};
                    let mut goal=Vec3::ZERO;
                    // SAFETY: C++ reads the two fixed-layout snapshots during this call only.
                    let score=unsafe{h3_bot_entry(&self.views[vi],&q,&mut goal)};
                    if score>best {
                        best=score;
                        pilot.entry=Some(Choice{ride,goal,marker,since,attempt});
                    }
                }
            }
        }
        if let Some(e)=pilot.entry {
            let vehicle=self.vehicles.iter().find(|v|v.handle==e.ride.handle).unwrap();
            self.claims.push(Claim{team:me.team,owner:i,seat:e.ride,distance:me.pos.dist(vehicle.pos)});
        }
        if left || prev.map(|p|(p.ride,p.attempt))!=pilot.entry.map(|p|(p.ride,p.attempt)) {
            brain.path.clear();
            brain.path_cursor=0;
            brain.replan_cooldown=0;
            brain.goal_pos=pilot.goal();
        } else if pilot.entry.is_some(){
            brain.goal_pos=pilot.goal();
        }
    }

    pub(crate) fn apply(&mut self,i:usize,brain:&mut BotBrain,me:&BotUnitView<'_>,input:&mut PlayerInput){
        if !me.alive {return}
        let difficulty=brain.difficulty();
        let pilot=&mut brain.pilot;
        let Some((vi,si))=self.mounted(&self.units[i]) else {
            // mp_bots.cpp::want_flip, interaction type 10. In Slayer there
            // is no objective trip, so only flip when already within reach.
            if brain.target.is_none() && input.prev_buttons&BTN_PICKUP==0 &&
                self.vehicles.iter().any(|v|v.flip_distance(&self.classes[v.class],&self.units[i],
                                                             self.sandbox,self.world).is_some()) {
                input.buttons|=BTN_PICKUP;
                brain.prev_buttons=input.buttons;
                return
            }
            if let Some(e)=pilot.entry{
                let v=self.vehicles.iter().find(|v|v.handle==e.ride.handle).unwrap();
                let seat=&self.classes[v.class].seats[e.ride.seat];
                let eye=self.units[i].body.eye_pos(&self.sandbox.biped);
                let mut io=[input.yaw,input.pitch,input.move_fwd,input.move_right];
                let throwing=input.held(crate::physics::BTN_GRENADE)||self.units[i].throwing();
                // SAFETY: all source input is borrowed for this call and io is four floats.
                unsafe{h3_bot_approach(&me.pos,&eye,&e.goal,&e.marker,i32::from(throwing),&mut io)}
                [input.yaw,input.pitch,input.move_fwd,input.move_right]=io;
                // Input is a request, not a teleport. Simulation::nearest_entry
                // rechecks occupancy, speed and line of sight at action time.
                input.buttons&=!BTN_PICKUP;
                if !throwing && eye.dist(e.marker)<seat.radius && input.prev_buttons&BTN_PICKUP==0 {
                    input.buttons|=BTN_PICKUP;
                }
                brain.prev_buttons=input.buttons;
            }
            return
        };
        let v=&self.vehicles[vi];
        let def=&self.classes[v.class];
        let seat=&def.seats[si];
        let fresh=pilot.mounted!=self.units[i].ride;
        pilot.mounted=self.units[i].ride;
        let recruit=self.recruit(i,v.pos);
        let driver=self.driver(vi);
        let mut crewed=false;
        let mut has_passenger=false;
        for (s,occupant) in def.seats.iter().zip(&v.occupants){
            if !s.driver && s.gunner {crewed|=occupant.is_some()}
            if !s.driver && !s.gunner && s.player_valid(){has_passenger|=occupant.is_none()}
        }
        let eye=v.world(seat.anchor);
        let mut enemy=Contact{feet:Vec3::ZERO,target:Vec3::ZERO,range:f32::MAX,unit:-1,vehicle:-1,tank:0};
        let mut shields=1.;
        let projectile=self.sandbox.mounts.get(&seat.weapon).and_then(|w|w.barrels.first())
            .and_then(|b|b.projectile).map(|p|&self.sandbox.projectiles[p]);
        let blast=projectile.and_then(|p|p.detonation_damage).map_or(0.,|id|self.sandbox.damage_effects[id].radius[1]);
        if let Some(tid)=brain.target.filter(|_|brain.hidden_grace_ticks==38){
            let other=&self.units[tid];
            enemy.feet=other.body.pos;
            enemy.target=brain.last_known_target_pos;
            enemy.unit=tid as i32;
            shields=other.vit.shield;
            if let Some((target,_))=self.mounted(other) {
                let ev=&self.views[target];
                enemy.target=ev.center;
                enemy.vehicle=target as i32;
                enemy.tank=(ev.radius<3.8 && (ev.kind==0 || (ev.kind==3 && ev.radius>1.6))).into();
            } else if blast>0. {
                let ground=enemy.feet+Vec3::new(0.,0.,0.08);
                if self.world.has_los(eye,ground){enemy.target=ground;}
            }
            enemy.range=eye.dist(enemy.target);
            if enemy.range<15. {pilot.close_until=self.tick+23}
        }
        let safe=|radius:f32|radius<=0. || (enemy.range>radius && !self.units.iter().enumerate()
            .any(|(j,u)|u.alive && self.ally(i,j) && u.body.pos.dist(enemy.target)<=radius));
        let ready=enemy.unit>=0 && brain.react_ticks==0 && self.world.has_los(eye,enemy.target) && safe(blast);
        let bomb_safe=safe(4.5);
        let tick=self.tick;
        let r=Request {
            role:Role::new(def,seat),tick:tick as i32,slot:i as i32,fresh:fresh.into(),teams:(me.team>=0).into(),
            crewed:crewed.into(),has_driver:driver.is_some().into(),recruit:recruit.map_or(-1,|j|j as i32),
            ally_near:recruit.is_some_and(|j|self.units[j].body.pos.dist(v.pos)<14.).into(),
            human_approaching:self.humans(i,v).approaching().into(),
            has_passenger:has_passenger.into(),close_combat:(tick<pilot.close_until).into(),
            damaged:me.took_recent_damage.into(),last_fired:self.units[i].last_fired_tick as i32,
            ready:ready.into(),bomb_safe:bomb_safe.into(),difficulty,
            seed:if fresh {brain.rng.next_u32()} else {0},yaw:me.yaw,pitch:me.pitch,strafe_dir:brain.strafe_dir,shields,
            projectile_speed:projectile.map_or(0.,|p|p.initial_velocity),
            gravity:projectile.map_or(0.,|p|p.air_gravity_scale*GRAVITY),
            eye,destination:brain.goal_pos.unwrap_or(v.pos),recruit_pos:recruit.map_or(v.pos,|id|self.units[id].body.pos),
            enemy,
        };
        if self.candidates.is_empty() && seat.driver {
            // The packed map exposes walkable floor nodes, not a .nav service.
            // Spread the 64 tour candidates across the entire BSP.
            let n=self.nav.nodes.len();
            let count=n.min(64);
            for j in 0..count {
                let node=&self.nav.nodes[j*n/count];
                if node.edges.iter().any(|e|e.kind==NavEdgeKind::Walk){self.candidates.push(node.pos)}
            }
        }
        let mut out=Response::default();
        let storage=pilot.state.get_or_insert_with(||Box::new([0;384]));
        // SAFETY: vi and si were checked in mounted(). Snapshots are immutable
        // for this call, storage is private to this bot, and callbacks borrow
        // the matching graph and collision mesh. No pointer escapes the call.
        unsafe{h3_bot_drive(storage.as_mut_ptr(),std::ptr::from_ref(self.world).cast(),std::ptr::from_ref(self.nav).cast(),
            self.views.as_ptr(), self.views.len() as i32,vi as i32,self.candidates.as_ptr(),
            self.candidates.len() as i32,&r,&mut out)};
        input.buttons&=!(BTN_SWITCH_WEAPON|BTN_PICKUP);
        if pilot.control {
            input.yaw=out.yaw;
            input.pitch=out.pitch;
            input.move_fwd=out.forward;
            input.move_right=-out.left;
            input.buttons=0;
            for (condition,button) in [(out.jump,BTN_JUMP),(out.crouch,BTN_CROUCH),
                                      (out.primary,BTN_FIRE_PRIMARY),(out.secondary,BTN_FIRE_LEFT)]{
                if condition!=0 {input.buttons|=button;}
            }
        }
        if out.dismount!=0 && input.prev_buttons&BTN_PICKUP==0 {
            input.buttons=BTN_PICKUP;
            pilot.avoid_vehicle(v.handle,tick+if out.wedged!=0 {3600} else {450});
        }
        brain.prev_buttons=input.buttons;
    }
}
